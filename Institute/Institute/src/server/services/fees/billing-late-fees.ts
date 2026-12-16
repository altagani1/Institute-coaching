import type { Prisma } from "@prisma/client";

import {
  waiveFineSchema,
  type WaiveFineInput,
} from "@/features/fees/schemas/billing";
import { addDaysCivil, type CivilDate } from "@/lib/dates";
import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit";
import {
  deriveInvoiceStatus,
  lateFeeAccrual,
  type LateFeeRuleSpec,
} from "@/server/services/fees/billing-rules";
import {
  civilToDbDate,
  dbDateToCivil,
  jobTenantContext,
  requirePermission,
} from "@/server/services/fees/billing-shared";
import {
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Late fees (08 §1.9): the `apply-late-fees` daily job (hourly gate ->
 * local 01:30, after dues) and the compensating `waiveFine` action.
 *
 * Late fees mutate the INVOICE (fine line + `fine_paisa`/`net_paisa`), never
 * a payment — payments stay immutable facts (ADR-6). Idempotency is the
 * `uq_late_fee_applications_invoice_id_rule_id_applied_on` unique key: one
 * application per (invoice, rule, local day); `fixed`/`percent` rules apply
 * once ever, `per_day` accrues by difference (billing-rules.lateFeeAccrual).
 *
 * Rule scoping: a class-specific rule SHADOWS the institute default
 * (`class_id` NULL) for that class's invoices — mirroring structure
 * resolution; two rules in the same scope both apply (explicit admin
 * configuration).
 */

export interface LateFeeRunStats {
  invoicesFined: number;
  finesApplied: number;
  fineTotalPaisa: string;
}

async function applyLateFeesTx(
  tx: TenantTransaction,
  ctx: TenantContext,
  today: CivilDate,
): Promise<LateFeeRunStats> {
  const rules = await tx.lateFeeRule.findMany({
    where: { isActive: true },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      classId: true,
      graceDays: true,
      kind: true,
      amountPaisa: true,
      percentBp: true,
      capPaisa: true,
    },
  });
  if (rules.length === 0) {
    return { invoicesFined: 0, finesApplied: 0, fineTotalPaisa: "0" };
  }

  // Overdue = past due_date + grace; pre-filter with the SMALLEST grace so
  // the per-invoice accrual math (which applies the exact grace) sees every
  // possibly-eligible row.
  const minGrace = Math.min(...rules.map((rule) => rule.graceDays));
  const cutoff = addDaysCivil(today, -(minGrace + 1));
  const invoices = await tx.feeInvoice.findMany({
    where: {
      status: { in: ["issued", "partially_paid"] },
      dueDate: { lte: civilToDbDate(cutoff) },
    },
    select: {
      id: true,
      netPaisa: true,
      paidPaisa: true,
      finePaisa: true,
      dueDate: true,
      enrollment: { select: { classId: true } },
    },
  });
  if (invoices.length === 0) {
    return { invoicesFined: 0, finesApplied: 0, fineTotalPaisa: "0" };
  }

  const defaultRules = rules.filter((rule) => rule.classId === null);
  const rulesByClass = new Map<string, typeof rules>();
  for (const rule of rules) {
    if (rule.classId === null) continue;
    const list = rulesByClass.get(rule.classId) ?? [];
    list.push(rule);
    rulesByClass.set(rule.classId, list);
  }

  // Prior applications: per (invoice, rule) -> total applied + any-day flag.
  const applications = await tx.lateFeeApplication.findMany({
    where: { invoiceId: { in: invoices.map((invoice) => invoice.id) } },
    select: {
      invoiceId: true,
      ruleId: true,
      appliedOn: true,
      item: { select: { amountPaisa: true } },
    },
  });
  const keyOf = (invoiceId: string, ruleId: string) => `${invoiceId}:${ruleId}`;
  const appliedTotal = new Map<string, bigint>();
  const appliedToday = new Set<string>();
  for (const application of applications) {
    const key = keyOf(application.invoiceId, application.ruleId);
    appliedTotal.set(
      key,
      (appliedTotal.get(key) ?? 0n) + application.item.amountPaisa,
    );
    if (dbDateToCivil(application.appliedOn) === today) appliedToday.add(key);
  }

  interface PlannedFine {
    invoiceId: string;
    rule: (typeof rules)[number];
    amountPaisa: bigint;
  }
  const planned: PlannedFine[] = [];
  for (const invoice of invoices) {
    const scoped =
      rulesByClass.get(invoice.enrollment.classId) ??
      (defaultRules.length > 0 ? defaultRules : []);
    for (const rule of scoped) {
      const key = keyOf(invoice.id, rule.id);
      if (appliedToday.has(key)) continue; // daily idempotency (re-run no-op)
      const spec: LateFeeRuleSpec = {
        kind: rule.kind,
        graceDays: rule.graceDays,
        amountPaisa: rule.amountPaisa,
        percentBp: rule.percentBp,
        capPaisa: rule.capPaisa,
      };
      const amount = lateFeeAccrual({
        rule: spec,
        dueDate: dbDateToCivil(invoice.dueDate),
        today,
        balancePaisa: invoice.netPaisa - invoice.paidPaisa,
        alreadyAppliedPaisa: appliedTotal.get(key) ?? 0n,
        hasAnyApplication: appliedTotal.has(key),
      });
      if (amount > 0n) planned.push({ invoiceId: invoice.id, rule, amountPaisa: amount });
    }
  }
  if (planned.length === 0) {
    return { invoicesFined: 0, finesApplied: 0, fineTotalPaisa: "0" };
  }

  // 2 stamped rows per fine: the `fine` item + the invoice update.
  // (`late_fee_applications` is category O — no sync columns.)
  const rowVersions = await allocateRowVersions(
    tx,
    ctx.instituteId,
    planned.length * 2,
  );
  let versionIndex = 0;
  const nextVersion = () => {
    const value = rowVersions[versionIndex];
    versionIndex += 1;
    if (value === undefined) {
      throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
    }
    return value;
  };

  const finedInvoices = new Set<string>();
  let fineTotal = 0n;
  for (const fine of planned) {
    const itemId = newId();
    await tx.feeInvoiceItem.create({
      data: {
        id: itemId,
        invoiceId: fine.invoiceId,
        lineType: "fine",
        label: fine.rule.name,
        amountPaisa: fine.amountPaisa,
        lateFeeRuleId: fine.rule.id,
        ...syncCreateStamp({
          rowVersion: nextVersion(),
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.FeeInvoiceItemUncheckedCreateInput,
    });
    await tx.lateFeeApplication.create({
      data: {
        id: newId(),
        invoiceId: fine.invoiceId,
        ruleId: fine.rule.id,
        appliedOn: civilToDbDate(today),
        itemId,
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      } as Prisma.LateFeeApplicationUncheckedCreateInput,
    });
    await tx.feeInvoice.update({
      where: { id: fine.invoiceId },
      data: {
        finePaisa: { increment: fine.amountPaisa },
        netPaisa: { increment: fine.amountPaisa },
        ...syncUpdateStamp({
          rowVersion: nextVersion(),
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    finedInvoices.add(fine.invoiceId);
    fineTotal += fine.amountPaisa;
  }

  await writeAudit(tx, ctx, {
    action: "fees.late_fees.applied",
    entityType: "late_fee_run",
    entityId: newId(),
    after: {
      applied_on: today,
      fines: planned.length,
      invoices: finedInvoices.size,
      fine_total_paisa: fineTotal.toString(),
    },
  });

  return {
    invoicesFined: finedInvoices.size,
    finesApplied: planned.length,
    fineTotalPaisa: fineTotal.toString(),
  };
}

/**
 * Apply the day's late fees for one institute (`today` = institute-local
 * civil date, ADR-8). Called by the `apply-late-fees` cron orchestrator.
 */
export async function applyLateFeesForInstitute(
  instituteId: string,
  today: CivilDate,
  requestId: string,
): Promise<LateFeeRunStats> {
  const ctx = jobTenantContext(instituteId, requestId);
  return withTenantTransaction(ctx, (tx) => applyLateFeesTx(tx, ctx, today), {
    timeout: 60_000,
  });
}

/* -------------------------------------------------------------------------- *
 * waiveFine — compensating discount line (08 §1.9, fees:approve)
 * -------------------------------------------------------------------------- */

export interface WaivedFineView {
  invoiceId: string;
  itemId: string;
  netPaisa: string;
}

/**
 * Waiving never deletes the fine line — it adds a compensating `discount`
 * line (the invoice stays self-explaining) and re-derives net/status. The
 * waiver is bounded by both the accumulated fines and the open balance.
 */
export async function waiveFine(
  ctx: TenantContext,
  rawInput: WaiveFineInput,
): Promise<WaivedFineView> {
  requirePermission(ctx, "fees:approve");
  const input = waiveFineSchema.parse(rawInput);
  const amount = BigInt(input.amountPaisa);

  return withTenantTransaction(ctx, async (tx) => {
    const invoice = await tx.feeInvoice.findFirst({
      where: { id: input.invoiceId },
      select: {
        id: true,
        status: true,
        finePaisa: true,
        netPaisa: true,
        paidPaisa: true,
        studentId: true,
      },
    });
    if (invoice === null) {
      throw notFoundError("FEE_INVOICE_NOT_FOUND", "Invoice not found.");
    }
    if (invoice.status === "cancelled") {
      throw new AppError(
        "FEE_INVOICE_CANCELLED",
        "A cancelled invoice has nothing to waive.",
        409,
      );
    }
    const balance = invoice.netPaisa - invoice.paidPaisa;
    if (invoice.status === "paid" || balance <= 0n) {
      throw new AppError(
        "FEE_INVOICE_SETTLED",
        "The invoice is already settled — nothing left to waive.",
        409,
      );
    }
    if (amount > invoice.finePaisa || amount > balance) {
      throw new AppError(
        "FEE_WAIVER_EXCEEDS_FINE",
        "The waiver cannot exceed the accumulated fines or the open balance.",
        409,
        {
          details: {
            finePaisa: invoice.finePaisa.toString(),
            balancePaisa: balance.toString(),
          },
        },
      );
    }

    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 2);
    const itemId = newId();
    await tx.feeInvoiceItem.create({
      data: {
        id: itemId,
        invoiceId: invoice.id,
        lineType: "discount",
        label: `Fine waiver — ${input.reason}`,
        amountPaisa: amount,
        ...syncCreateStamp({
          rowVersion: rowVersions[0] ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.FeeInvoiceItemUncheckedCreateInput,
    });

    const netPaisa = invoice.netPaisa - amount;
    await tx.feeInvoice.update({
      where: { id: invoice.id },
      data: {
        discountPaisa: { increment: amount },
        netPaisa,
        status: deriveInvoiceStatus(netPaisa, invoice.paidPaisa),
        ...syncUpdateStamp({
          rowVersion: rowVersions[1] ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "fees.fine.waived",
      entityType: "fee_invoice",
      entityId: invoice.id,
      before: { net_paisa: invoice.netPaisa.toString() },
      after: {
        waived_paisa: amount.toString(),
        net_paisa: netPaisa.toString(),
        reason: input.reason,
      },
    });

    return {
      invoiceId: invoice.id,
      itemId,
      netPaisa: netPaisa.toString(),
    };
  });
}
