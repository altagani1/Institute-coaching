import type { Prisma } from "@prisma/client";

import {
  reopenPeriodSchema,
  type ReopenPeriodInput,
} from "@/features/fees/schemas/billing";
import { addDaysCivil, monthRange, type CivilDate } from "@/lib/dates";
import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit";
import { ensureFinancePeriod } from "@/server/services/fees/billing";
import {
  civilToDbDate,
  jobTenantContext,
  requirePermission,
} from "@/server/services/fees/billing-shared";
import { emitEvent } from "@/server/services/notifications/outbox";
import {
  allocateRowVersions,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Finance periods — the ONE monthly close for fees AND expenses (08 §2.2,
 * 02 §6.11): a closed month means "the books of July are done" for both
 * modules. Driven by the `monthly-close` cron (hourly gate -> local 02:00,
 * day 1, closes the prior month; 09 §5.2); a blocked close marks its
 * `job_runs` row failed and is re-attempted by the next gated tick until the
 * violations are resolved (skip + alert semantics — 08 §2.5).
 *
 * Reconciliation invariants (08 §1.10; violations of 1–4 + held/voucher
 * checks abort with `FEE_RECONCILIATION_FAILED` + details):
 *   1. `fee_invoices.paid_paisa` = SUM(payment_allocations) per invoice
 *   2. SUM(allocations) <= `amount_paisa` per payment (shortfall = credit)
 *   3. no allocations reference held or voided payments
 *   4. receipt book contiguous (sequence count == numbered payments; every
 *      confirmed/voided payment carries a number — held rows never do)
 *   5. no unresolved held payments recorded up to the period end (sync §6 G1)
 *   6. stale devices ("possible unsynced cash") — WARNING only, never blocks
 *   plus 08 §2.2: zero unapproved (`recorded`) vouchers in the period, and
 *   every active monthly recurring template generated for the period.
 */

export interface CloseViolation {
  check: string;
  message: string;
  entityIds?: string[];
}

export interface MonthlyCloseResult {
  period: CivilDate;
  summary: {
    feesBilledPaisa: string;
    feesCollectedPaisa: string;
    feesOutstandingPaisa: string;
    expenseTotalPaisa: string;
    netPaisa: string;
  };
  warnings: CloseViolation[];
}

/** UTC instant of local midnight opening `civil` in `timeZone` (ADR-8). */
export function zonedCivilStartUtc(civil: CivilDate, timeZone: string): Date {
  // Two-pass offset resolution: guess UTC midnight, measure the zone's wall
  // clock there, correct by the difference. Exact for all fixed-offset and
  // DST zones at month boundaries (offsets are stable within the hour).
  const guess = new Date(`${civil}T00:00:00.000Z`);
  const wall = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(guess);
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(wall.find((part) => part.type === type)?.value ?? "0");
  const wallAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return new Date(guess.getTime() - (wallAsUtc - guess.getTime()));
}

/* -------------------------------------------------------------------------- *
 * Reconciliation checks (reads only)
 * -------------------------------------------------------------------------- */

async function collectViolations(
  tx: TenantTransaction,
  periodEndUtc: Date,
  periodStart: CivilDate,
  periodEnd: CivilDate,
): Promise<{ violations: CloseViolation[]; warnings: CloseViolation[] }> {
  const violations: CloseViolation[] = [];
  const warnings: CloseViolation[] = [];

  // (1) paid_paisa == SUM(allocations) per invoice — institute-wide.
  const invoices = await tx.feeInvoice.findMany({
    where: { status: { not: "cancelled" } },
    select: { id: true, paidPaisa: true },
  });
  const allocationSums = await tx.paymentAllocation.groupBy({
    by: ["invoiceId"],
    _sum: { amountPaisa: true },
  });
  const allocatedByInvoice = new Map(
    allocationSums.map((row) => [row.invoiceId, row._sum.amountPaisa ?? 0n]),
  );
  const paidMismatch = invoices
    .filter(
      (invoice) =>
        invoice.paidPaisa !== (allocatedByInvoice.get(invoice.id) ?? 0n),
    )
    .map((invoice) => invoice.id);
  if (paidMismatch.length > 0) {
    violations.push({
      check: "invoice_paid_matches_allocations",
      message: "fee_invoices.paid_paisa disagrees with payment_allocations.",
      entityIds: paidMismatch,
    });
  }

  // (2) SUM(allocations) <= amount per payment; (3) no allocations on
  // held/voided payments.
  const paymentAllocationSums = await tx.paymentAllocation.groupBy({
    by: ["paymentId"],
    _sum: { amountPaisa: true },
  });
  const allocatedPaymentIds = paymentAllocationSums.map((row) => row.paymentId);
  const allocatedPayments = await tx.feePayment.findMany({
    where: { id: { in: allocatedPaymentIds } },
    select: { id: true, amountPaisa: true, status: true },
  });
  const paymentById = new Map(allocatedPayments.map((p) => [p.id, p]));
  const overAllocated: string[] = [];
  const badStatus: string[] = [];
  for (const row of paymentAllocationSums) {
    const payment = paymentById.get(row.paymentId);
    if (payment === undefined) continue; // RLS-invisible: impossible in-tenant
    if ((row._sum.amountPaisa ?? 0n) > payment.amountPaisa) {
      overAllocated.push(payment.id);
    }
    if (payment.status !== "confirmed") badStatus.push(payment.id);
  }
  if (overAllocated.length > 0) {
    violations.push({
      check: "payment_not_over_allocated",
      message: "A payment is allocated beyond its amount.",
      entityIds: overAllocated,
    });
  }
  if (badStatus.length > 0) {
    violations.push({
      check: "allocations_reference_confirmed_payments",
      message: "Allocations reference held or voided payments.",
      entityIds: badStatus,
    });
  }

  // (4) receipt book contiguous: numbered payments == sequence high-water
  // (voided receipts stay in the book), and every CONFIRMED payment carries
  // a number. Held rows never consume one, and a void-REFUNDED held payment
  // is deliberately never numbered (sync §6 G1 — no sequence gap).
  const sequence = await tx.$queryRaw<{ next_value: bigint }[]>`
    SELECT next_value FROM number_sequences
     WHERE institute_id = current_setting('app.institute_id', true)::uuid
       AND kind = 'receipt'`;
  const nextValue = sequence[0]?.next_value;
  if (nextValue !== undefined) {
    const numbered = await tx.feePayment.count({
      where: { receiptNo: { not: null } },
    });
    const unnumbered = await tx.feePayment.count({
      where: { status: "confirmed", receiptNo: null },
    });
    if (BigInt(numbered) !== nextValue - 1n || unnumbered > 0) {
      violations.push({
        check: "receipt_book_contiguous",
        message: `Receipt book mismatch: sequence has issued ${(nextValue - 1n).toString()} numbers, ${numbered} payments are numbered, ${unnumbered} confirmed payments lack a number.`,
      });
    }
  }

  // (5) unresolved held payments recorded up to the period end block the
  // close (sync §6 G1 resolution surface must drain first).
  const held = await tx.feePayment.findMany({
    where: { status: "held", recordedAt: { lt: periodEndUtc } },
    select: { id: true },
  });
  if (held.length > 0) {
    violations.push({
      check: "no_unresolved_held_payments",
      message:
        "Unresolved held payments exist — confirm or void-refund them before closing the month.",
      entityIds: held.map((row) => row.id),
    });
  }

  // 08 §2.2 — zero unapproved vouchers dated inside the period.
  const unapproved = await tx.expenseVoucher.findMany({
    where: {
      status: "recorded",
      expenseDate: {
        gte: civilToDbDate(periodStart),
        lte: civilToDbDate(periodEnd),
      },
    },
    select: { id: true },
  });
  if (unapproved.length > 0) {
    violations.push({
      check: "no_unapproved_vouchers",
      message: "Vouchers in the period still await approval.",
      entityIds: unapproved.map((row) => row.id),
    });
  }

  // 08 §2.2 — every active MONTHLY recurring template generated for the
  // period (quarterly/yearly cadences are validated by their own generator).
  const ungenerated = await tx.recurringExpenseTemplate.findMany({
    where: {
      isActive: true,
      frequency: "monthly",
      OR: [
        { lastGeneratedPeriod: null },
        { lastGeneratedPeriod: { lt: civilToDbDate(periodStart) } },
      ],
    },
    select: { id: true },
  });
  if (ungenerated.length > 0) {
    violations.push({
      check: "recurring_templates_generated",
      message: "Recurring expense templates have not generated for the period.",
      entityIds: ungenerated.map((row) => row.id),
    });
  }

  // (6) WARNING — devices silent since before period end ("possible unsynced
  // cash", sync §9 device-loss failure mode). Never blocks.
  const staleDevices = await tx.syncDevice.findMany({
    where: { revokedAt: null, lastSeenAt: { lt: periodEndUtc } },
    select: { id: true },
  });
  if (staleDevices.length > 0) {
    warnings.push({
      check: "stale_devices",
      message:
        "Devices have not synced since before the period end — possible unsynced cash.",
      entityIds: staleDevices.map((row) => row.id),
    });
  }

  return { violations, warnings };
}

/* -------------------------------------------------------------------------- *
 * Close
 * -------------------------------------------------------------------------- */

/**
 * Close `period` (first-of-month civil date) for one institute: run the
 * reconciliation, write the `monthly_finance_summaries` snapshot (02 §7.4 —
 * the ONE materialized aggregate), flip `finance_periods` to closed and make
 * sure the following month's row exists open. One transaction — a violation
 * aborts everything with `FEE_RECONCILIATION_FAILED`.
 */
export async function closeFinancePeriodForInstitute(
  instituteId: string,
  period: CivilDate,
  timezone: string,
  requestId: string,
  actorCtx?: TenantContext,
): Promise<MonthlyCloseResult> {
  const ctx = actorCtx ?? jobTenantContext(instituteId, requestId);
  const { start, end } = monthRange(period);
  const nextPeriod = addDaysCivil(end, 1);
  const startUtc = zonedCivilStartUtc(start, timezone);
  const endUtc = zonedCivilStartUtc(nextPeriod, timezone);

  return withTenantTransaction(
    ctx,
    async (tx) => {
      const status = await ensureFinancePeriod(tx, ctx, period);
      if (status === "closed") {
        throw new AppError(
          "FEE_PERIOD_CLOSED",
          `The ${period.slice(0, 7)} books are already closed.`,
          409,
        );
      }

      const { violations, warnings } = await collectViolations(
        tx,
        endUtc,
        start,
        end,
      );
      if (violations.length > 0) {
        throw new AppError(
          "FEE_RECONCILIATION_FAILED",
          "Month-end reconciliation failed — resolve the listed violations and re-run the close.",
          409,
          { details: { period, violations } },
        );
      }

      // -- Summary totals (02 §7.4) -------------------------------------------
      // Billed: monthly invoices OF the period + ad-hoc invoices created in it.
      const billedMonthly = await tx.feeInvoice.aggregate({
        where: { period: civilToDbDate(period), status: { not: "cancelled" } },
        _sum: { netPaisa: true },
      });
      const billedAdHoc = await tx.feeInvoice.aggregate({
        where: {
          period: null,
          status: { not: "cancelled" },
          createdAt: { gte: startUtc, lt: endUtc },
        },
        _sum: { netPaisa: true },
      });
      const feesBilled =
        (billedMonthly._sum.netPaisa ?? 0n) + (billedAdHoc._sum.netPaisa ?? 0n);

      // Collected: confirmed payments by server apply time (`recorded_at` is
      // the financial ordering clock, sync §9).
      const collected = await tx.feePayment.aggregate({
        where: {
          status: "confirmed",
          recordedAt: { gte: startUtc, lt: endUtc },
        },
        _sum: { amountPaisa: true },
      });
      const feesCollected = collected._sum.amountPaisa ?? 0n;

      // Outstanding: open balances across the book as of the close.
      const openInvoices = await tx.feeInvoice.findMany({
        where: { status: { in: ["issued", "partially_paid"] } },
        select: { netPaisa: true, paidPaisa: true },
      });
      const feesOutstanding = openInvoices.reduce((sum, invoice) => {
        const balance = invoice.netPaisa - invoice.paidPaisa;
        return balance > 0n ? sum + balance : sum;
      }, 0n);

      // Expenses: non-voided vouchers dated in the period (civil dates).
      const vouchers = await tx.expenseVoucher.findMany({
        where: {
          status: { not: "voided" },
          expenseDate: {
            gte: civilToDbDate(start),
            lte: civilToDbDate(end),
          },
        },
        select: { categoryId: true, amountPaisa: true },
      });
      let expenseTotal = 0n;
      const byCategory: Record<string, string> = {};
      for (const voucher of vouchers) {
        expenseTotal += voucher.amountPaisa;
        byCategory[voucher.categoryId] = (
          BigInt(byCategory[voucher.categoryId] ?? "0") + voucher.amountPaisa
        ).toString();
      }
      const net = feesCollected - expenseTotal;

      // Rewritten only when the latest period is reopened and re-closed.
      const existingSummary = await tx.monthlyFinanceSummary.findFirst({
        where: { period: civilToDbDate(period) },
        select: { id: true },
      });
      const summaryData = {
        feesBilledPaisa: feesBilled,
        feesCollectedPaisa: feesCollected,
        feesOutstandingPaisa: feesOutstanding,
        expenseTotalPaisa: expenseTotal,
        expenseByCategory: byCategory,
        netPaisa: net,
        computedAt: new Date(),
        updatedBy: ctx.userId,
      };
      if (existingSummary === null) {
        await tx.monthlyFinanceSummary.create({
          data: {
            id: newId(),
            period: civilToDbDate(period),
            ...summaryData,
            createdBy: ctx.userId,
          } as Prisma.MonthlyFinanceSummaryUncheckedCreateInput,
        });
      } else {
        await tx.monthlyFinanceSummary.update({
          where: { id: existingSummary.id },
          data: { ...summaryData, version: { increment: 1 } },
        });
      }

      // -- Flip the period + open the next month ------------------------------
      const periodRow = await tx.financePeriod.findFirst({
        where: { period: civilToDbDate(period) },
        select: { id: true },
      });
      if (periodRow === null) {
        throw new AppError("INT_UNEXPECTED", "finance_periods row vanished.", 500);
      }
      const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
      await tx.financePeriod.update({
        where: { id: periodRow.id },
        data: {
          status: "closed",
          closedBy: ctx.userId,
          closedAt: new Date(),
          ...syncUpdateStamp({
            rowVersion: rowVersion ?? 0n,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
      await ensureFinancePeriod(tx, ctx, nextPeriod);

      await writeAudit(tx, ctx, {
        action: "expenses.period.closed",
        entityType: "finance_period",
        entityId: periodRow.id,
        after: {
          period,
          fees_billed_paisa: feesBilled.toString(),
          fees_collected_paisa: feesCollected.toString(),
          expense_total_paisa: expenseTotal.toString(),
          warnings: warnings.length,
        },
      });
      await emitEvent(tx, ctx.instituteId, {
        eventType: "expenses.period.closed",
        entityType: "finance_period",
        entityId: periodRow.id,
        payload: { period, netPaisa: net.toString() },
        dedupeKey: `expenses.period.closed:${period.slice(0, 7)}`,
      });

      return {
        period,
        summary: {
          feesBilledPaisa: feesBilled.toString(),
          feesCollectedPaisa: feesCollected.toString(),
          feesOutstandingPaisa: feesOutstanding.toString(),
          expenseTotalPaisa: expenseTotal.toString(),
          netPaisa: net.toString(),
        },
        warnings,
      };
    },
    { timeout: 60_000 },
  );
}

/**
 * Raise the admin alert for a blocked close (skip + alert semantics, 08
 * §2.5): the institute's run is marked failed by the orchestrator and the
 * next gated tick re-attempts; this event feeds the admin task surface.
 */
export async function emitCloseBlocked(
  instituteId: string,
  period: CivilDate,
  violations: CloseViolation[],
  requestId: string,
): Promise<void> {
  const ctx = jobTenantContext(instituteId, requestId);
  await withTenantTransaction(ctx, async (tx) => {
    await emitEvent(tx, instituteId, {
      eventType: "fees.period.close_blocked",
      entityType: "finance_period",
      entityId: newId(),
      payload: {
        period,
        violations: violations.map((violation) => ({
          check: violation.check,
          message: violation.message,
        })),
      },
      // One alert per (period, day-of-violation-set) would spam — dedupe per
      // period; the admin surface reads the latest payload from job_runs.
      dedupeKey: `fees.period.close_blocked:${period.slice(0, 7)}`,
    });
  });
}

/* -------------------------------------------------------------------------- *
 * reopenPeriod — admin, LATEST closed period only (08 §2.2 / 02 §6.11)
 * -------------------------------------------------------------------------- */

export interface ReopenedPeriodView {
  period: CivilDate;
}

export async function reopenPeriod(
  ctx: TenantContext,
  rawInput: ReopenPeriodInput,
): Promise<ReopenedPeriodView> {
  requirePermission(ctx, "fees:approve");
  const input = reopenPeriodSchema.parse(rawInput);
  const period = input.period as CivilDate;

  return withTenantTransaction(ctx, async (tx) => {
    const row = await tx.financePeriod.findFirst({
      where: { period: civilToDbDate(period) },
      select: { id: true, status: true },
    });
    if (row === null || row.status !== "closed") {
      throw notFoundError(
        "FEE_PERIOD_NOT_CLOSED",
        "That month is not a closed period.",
      );
    }
    const latestClosed = await tx.financePeriod.findFirst({
      where: { status: "closed" },
      orderBy: { period: "desc" },
      select: { id: true },
    });
    if (latestClosed?.id !== row.id) {
      throw new AppError(
        "FEE_PERIOD_NOT_LATEST",
        "Only the latest closed period can be reopened — earlier months are immutable.",
        409,
      );
    }

    const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
    await tx.financePeriod.update({
      where: { id: row.id },
      data: {
        status: "open",
        closedBy: null,
        closedAt: null,
        ...syncUpdateStamp({
          rowVersion: rowVersion ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "fees.period.reopened",
      entityType: "finance_period",
      entityId: row.id,
      before: { status: "closed" },
      after: { status: "open", period },
    });

    return { period };
  });
}
