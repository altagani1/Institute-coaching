import { z } from "zod";

import { formatCivil, isValidCivilDate, type CivilDate } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import type { TenantTransaction } from "@/server/db/rls";
import { civilToDbDate } from "@/server/services/fees/billing-shared";
import {
  resolveGuardianSmsTargets,
  resolveRoleUsers,
} from "@/server/services/notifications/recipients";
import {
  registerEventHandler,
  type EventRecipient,
} from "@/server/services/notifications/registry";

/**
 * Fees-module event contributions (09 §3.1 rows: `fees.invoice.generated`,
 * `fees.reminder.triggered`, plus the close-blocked admin alert). Emitters
 * live in `src/server/services/fees/**`; everything channel-ward is owned by
 * the notifications engine.
 */

const CivilDateString = z
  .string()
  .refine(isValidCivilDate, "expected 'YYYY-MM-DD'");

/* -------------------------------------------------------------------------- *
 * fees.invoice.generated — dues job digest (1 admin in-app row per run)
 * -------------------------------------------------------------------------- */

const InvoiceGeneratedPayload = z.object({
  period: CivilDateString,
  invoicesCreated: z.number().int().nonnegative(),
});

registerEventHandler("fees.invoice.generated", {
  payload: InvoiceGeneratedPayload,
  channels: ["in_app"],
  templateKey: "fees.dues_generated_digest",
  category: "fees",
  resolveRecipients: (tx) => resolveRoleUsers(tx, ["admin"]),
  buildContent(payload) {
    return {
      title: "Monthly dues generated",
      body: `{{count}} fee invoices were generated for {{month}}.`,
      params: {
        count: String(payload.invoicesCreated),
        month: payload.period.slice(0, 7),
      },
      data: { url: "/fees/invoices", period: payload.period },
    };
  },
});

/* -------------------------------------------------------------------------- *
 * fees.period.close_blocked — monthly close skip + alert (08 §2.5)
 * -------------------------------------------------------------------------- */

const CloseBlockedPayload = z.object({
  period: CivilDateString,
  violations: z.array(z.object({ check: z.string(), message: z.string() })),
});

registerEventHandler("fees.period.close_blocked", {
  payload: CloseBlockedPayload,
  channels: ["in_app"],
  templateKey: "fees.period_close_blocked",
  category: "fees",
  resolveRecipients: (tx) => resolveRoleUsers(tx, ["admin"]),
  buildContent(payload) {
    const first = payload.violations[0]?.message ?? "reconciliation failed";
    return {
      title: "Monthly close blocked",
      body:
        `The close of {{month}} is blocked by {{count}} issue(s): ` +
        `{{first}} It will be retried daily until resolved.`,
      params: {
        month: payload.period.slice(0, 7),
        count: String(payload.violations.length),
        first,
      },
      data: { url: "/fees/held-payments", period: payload.period },
    };
  },
});

/* -------------------------------------------------------------------------- *
 * fees.reminder.triggered — the reminder ladder (09 §5.2, 08 §1.9)
 * -------------------------------------------------------------------------- */

export const FeeReminderPayload = z.object({
  /** Ladder stage in days relative to due date (-3, 0, +3, +7, +14). */
  stage: z.number().int(),
  invoiceId: z.uuid(),
  studentId: z.uuid(),
  amountDuePaisa: z.string().regex(/^\d+$/),
  dueDate: CivilDateString,
  /** Set by the job when `stage` is the LAST rung — admin escalation. */
  isFinalStage: z.boolean().default(false),
});
export type FeeReminderPayloadT = z.infer<typeof FeeReminderPayload>;

interface OpenSibling {
  studentName: string;
  duePaisa: bigint;
}

/**
 * Guardian-phone grouping at fan-out (09 §5.2): the event names ONE invoice,
 * but the SMS enumerates every open invoice due the same day across students
 * sharing the guardian's phone. Sibling events collapse onto one physical
 * message via the shared `dedupeScope` (`p:<phoneHash>:<stage>:<dueDate>`).
 */
async function openSiblingsByPhone(
  tx: TenantTransaction,
  phoneHash: string,
  dueDate: string,
): Promise<OpenSibling[]> {
  const phoneRows = await tx.studentPhone.findMany({
    where: { phoneHash, deletedAt: null, smsEnabled: true },
    select: { studentId: true },
  });
  const studentIds = [...new Set(phoneRows.map((row) => row.studentId))];
  if (studentIds.length === 0) return [];
  const invoices = await tx.feeInvoice.findMany({
    where: {
      studentId: { in: studentIds },
      dueDate: civilToDbDate(dueDate as CivilDate),
      status: { in: ["issued", "partially_paid"] },
    },
    select: {
      netPaisa: true,
      paidPaisa: true,
      student: { select: { fullName: true } },
    },
    orderBy: { invoiceNo: "asc" },
  });
  return invoices
    .filter((invoice) => invoice.netPaisa > invoice.paidPaisa)
    .map((invoice) => ({
      studentName: invoice.student.fullName,
      duePaisa: invoice.netPaisa - invoice.paidPaisa,
    }));
}

registerEventHandler("fees.reminder.triggered", {
  payload: FeeReminderPayload,
  channels: ["sms", "in_app"],
  templateKey: (payload) => `fees.reminder.${payload.stage}`,
  category: "fees",

  // Settle-check (09 §5.2): an invoice paid (or cancelled) between emit and
  // fan-out is skipped with reason 'expired' — the ladder stops itself.
  async suppressIf(tx, _instituteId, payload) {
    const invoice = await tx.feeInvoice.findUnique({
      where: { id: payload.invoiceId },
      select: { status: true, netPaisa: true, paidPaisa: true },
    });
    if (invoice === null) return "expired";
    if (invoice.status === "cancelled" || invoice.netPaisa <= invoice.paidPaisa) {
      return "expired";
    }
    return null;
  },

  async resolveRecipients(tx, _instituteId, payload) {
    const recipients: EventRecipient[] = [];

    const targets = await resolveGuardianSmsTargets(tx, [payload.studentId]);
    const target = targets.get(payload.studentId);
    if (target !== undefined) {
      const siblings = await openSiblingsByPhone(
        tx,
        target.phoneHash,
        payload.dueDate,
      );
      const total = siblings.reduce((sum, s) => sum + s.duePaisa, 0n);
      recipients.push({
        guardianId: target.guardianId,
        guardianPhone: target.phoneE164,
        channels: ["sms"],
        // One SMS per (phone, stage, due date) across sibling events.
        dedupeScope: `p:${target.phoneHash}:${payload.stage}:${payload.dueDate}`,
        params: {
          children: siblings
            .map((s) => `${s.studentName} ${formatPKR(s.duePaisa)}`)
            .join(", "),
          total: formatPKR(total),
        },
      });
    }

    if (payload.isFinalStage) {
      // Final rung escalates to an admin in-app defaulters alert, one row
      // per admin per (stage, due date) — not one per invoice.
      const admins = await resolveRoleUsers(tx, ["admin"]);
      for (const admin of admins) {
        recipients.push({
          ...admin,
          channels: ["in_app"],
          dedupeScope: `u:${admin.userId ?? ""}:final:${payload.stage}:${payload.dueDate}`,
        });
      }
    }
    return recipients;
  },

  buildContent(payload, locale) {
    const dueDate = formatCivil(payload.dueDate, "medium");
    const stageLabel =
      payload.stage < 0
        ? `due in ${-payload.stage} day(s)`
        : payload.stage === 0
          ? "due today"
          : `${payload.stage} day(s) overdue`;
    // `smsText` (guardian channel) enumerates the phone group's children;
    // `body` serves the in_app channel (final-stage admin escalation only).
    const data = { url: "/fees/defaulters", invoiceId: payload.invoiceId };
    if (locale === "ur") {
      return {
        title: "فیس یاد دہانی",
        body: `فیس کی آخری یاد دہانی بھیج دی گئی (آخری تاریخ ${dueDate})۔ نادہندگان کی فہرست دیکھیں۔`,
        smsText: `فیس یاد دہانی: {{children}}۔ کل واجب الادا {{total}}، آخری تاریخ ${dueDate}۔ اگر ادائیگی ہو چکی ہے تو نظر انداز کریں۔`,
        params: { dueDate, stage: stageLabel },
        data,
      };
    }
    return {
      title: `Fee reminder (${stageLabel})`,
      body: `Final-stage fee reminders (${stageLabel}) went out for invoices due ${dueDate}. Review the defaulters list.`,
      smsText: `Fee reminder: {{children}}. Total due {{total}} by ${dueDate}. If already paid, please ignore.`,
      params: { dueDate, stage: stageLabel },
      data,
    };
  },
});
