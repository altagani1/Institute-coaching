import type { Prisma } from "@prisma/client";

import type { ProrationMode } from "@/features/fees/schemas/billing";
import { addDaysCivil, type CivilDate } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  withSerializableTenantTransaction,
  withTenantTransaction,
  type TenantTransaction,
} from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit";
import {
  composeMonthlyInvoice,
  deriveInvoiceStatus,
  discountCoversPeriod,
  pickStructure,
  type ComposedInvoice,
  type DiscountSpec,
  type StructureCandidate,
} from "@/server/services/fees/billing-rules";
import {
  civilToDbDate,
  dbDateToCivil,
  jobTenantContext,
} from "@/server/services/fees/billing-shared";
import { emitEvent } from "@/server/services/notifications/outbox";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import {
  allocateRowVersions,
  syncCreateStamp,
} from "@/server/services/sync/stamp";

/**
 * Monthly dues generation — the heart of the billing engine (08 §1.4).
 *
 * Invoked by the `generate-monthly-dues` cron tick (hourly gate -> local
 * 00:30 on `institute_settings.billing_day`; 09 §5.2). Idempotent BY DB
 * CONSTRAINT, not job bookkeeping: `uq_fee_invoices_student_period` makes a
 * re-run (or crash-resume) regenerate nothing — already-invoiced students are
 * filtered inside the same transaction that inserts, and the partial unique
 * is the concurrency backstop.
 *
 * Per active enrollment: resolve the structure (08 §1.3), compose prorated
 * charge + discount lines (billing-rules.ts), auto-apply unallocated payment
 * remainders oldest-`recorded_at`-first (02 §6.6 — the derived-credit model:
 * there is NO credits table), allocate `invoice_no` from `number_sequences`
 * ONLY after every business check passed (ADR-3 gapless books), and stamp
 * every row with `row_version`/`hlc` so pull cursors ship the invoices to
 * offline devices (category R).
 *
 * Pages of 500 enrollments, one SERIALIZABLE transaction per page: credit
 * allocation reads payment remainders that a concurrently-applied
 * `fees.recordPayment` may be allocating too — serializable + retry keeps
 * the "credit == payments - allocations" identity exact (03 §5.3).
 */

export const DUES_PAGE_SIZE = 500;

export interface DuesGenerationSettings {
  /** `institute_settings.fee_due_day` — due = period + (day - 1). */
  feeDueDay: number;
  proration: ProrationMode;
}

export interface DuesRunStats {
  invoicesCreated: number;
  alreadyInvoiced: number;
  noStructure: number;
  creditAppliedPaisa: string;
  pages: number;
}

/* -------------------------------------------------------------------------- *
 * finance_periods — auto-created open per period (08 §2.5 / 02 §6.11)
 * -------------------------------------------------------------------------- */

/**
 * Ensure the `finance_periods` row for `period` exists (status 'open').
 * Category R — stamped so the client-side closed-period guard mirrors it.
 * Returns the row's status so callers can react to an already-closed month.
 */
export async function ensureFinancePeriod(
  tx: TenantTransaction,
  ctx: TenantContext,
  period: CivilDate,
): Promise<"open" | "closed"> {
  const existing = await tx.financePeriod.findFirst({
    where: { period: civilToDbDate(period) },
    select: { status: true },
  });
  if (existing !== null) return existing.status as "open" | "closed";

  const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
  await tx.financePeriod.create({
    data: {
      id: newId(),
      period: civilToDbDate(period),
      status: "open",
      ...syncCreateStamp({
        rowVersion: rowVersion ?? 0n,
        hlc: serverHlc(),
        actor: ctx.userId,
      }),
    } as Prisma.FinancePeriodUncheckedCreateInput,
  });
  return "open";
}

/**
 * Guard for backdated online money writes (08 §2.2): throws `code` when the
 * civil date falls inside a CLOSED period. Missing period rows count as open
 * (rows are auto-created lazily). Exported for the payments/expenses
 * services.
 */
export async function assertPeriodOpen(
  tx: TenantTransaction,
  civil: CivilDate,
  code: "FEE_PERIOD_CLOSED" | "EXP_PERIOD_CLOSED",
): Promise<void> {
  const period = `${civil.slice(0, 7)}-01` as CivilDate;
  const row = await tx.financePeriod.findFirst({
    where: { period: civilToDbDate(period) },
    select: { status: true },
  });
  if (row?.status === "closed") {
    throw new AppError(
      code,
      `The ${civil.slice(0, 7)} books are closed — reopen the period first (admin) or date the entry into the open month.`,
      409,
    );
  }
}

/* -------------------------------------------------------------------------- *
 * Dues generation
 * -------------------------------------------------------------------------- */

interface PaymentRemainder {
  paymentId: string;
  remainingPaisa: bigint;
}

interface PageOutcome {
  lastEnrollmentId: string | null;
  created: number;
  alreadyInvoiced: number;
  noStructure: number;
  creditApplied: bigint;
}

async function generatePage(
  tx: TenantTransaction,
  ctx: TenantContext,
  period: CivilDate,
  settings: DuesGenerationSettings,
  cursor: string | null,
): Promise<PageOutcome> {
  const enrollments = await tx.enrollment.findMany({
    where: {
      status: "active",
      ...(cursor === null ? {} : { id: { gt: cursor } }),
    },
    orderBy: { id: "asc" },
    take: DUES_PAGE_SIZE,
    select: {
      id: true,
      studentId: true,
      classId: true,
      batchId: true,
      enrolledOn: true,
    },
  });
  if (enrollments.length === 0) {
    return {
      lastEnrollmentId: null,
      created: 0,
      alreadyInvoiced: 0,
      noStructure: 0,
      creditApplied: 0n,
    };
  }
  const lastEnrollmentId = enrollments[enrollments.length - 1]?.id ?? null;

  // One student, one monthly invoice (uq_fee_invoices_student_period): a
  // student somehow holding two active enrollments bills once, first wins.
  const seen = new Set<string>();
  const candidates = enrollments.filter((enrollment) => {
    if (seen.has(enrollment.studentId)) return false;
    seen.add(enrollment.studentId);
    return true;
  });
  const studentIds = candidates.map((c) => c.studentId);

  // -- Idempotency filter (constraint-backed) --------------------------------
  const existing = await tx.feeInvoice.findMany({
    where: {
      period: civilToDbDate(period),
      studentId: { in: studentIds },
      status: { not: "cancelled" },
    },
    select: { studentId: true },
  });
  const invoiced = new Set(existing.map((row) => row.studentId));

  // -- Rule inputs -----------------------------------------------------------
  const structureRows = await tx.feeStructure.findMany({
    where: { effectiveFrom: { lte: civilToDbDate(period) } },
    select: { id: true, classId: true, batchId: true, effectiveFrom: true },
  });
  const structureCandidates: StructureCandidate[] = structureRows.map((row) => ({
    id: row.id,
    classId: row.classId,
    batchId: row.batchId,
    effectiveFrom: dbDateToCivil(row.effectiveFrom),
  }));

  const assignments = await tx.studentFeeAssignment.findMany({
    where: { enrollmentId: { in: candidates.map((c) => c.id) } },
    select: { enrollmentId: true, feeStructureId: true },
  });
  const assignmentByEnrollment = new Map(
    assignments.map((a) => [a.enrollmentId, a.feeStructureId]),
  );

  const discountRows = await tx.studentDiscount.findMany({
    where: { studentId: { in: studentIds } },
    select: {
      id: true,
      studentId: true,
      kind: true,
      percentBp: true,
      amountPaisa: true,
      appliesTo: true,
      reason: true,
      effectiveFrom: true,
      effectiveTo: true,
    },
  });
  const discountsByStudent = new Map<string, DiscountSpec[]>();
  for (const row of discountRows) {
    const spec: DiscountSpec = {
      id: row.id,
      kind: row.kind,
      percentBp: row.percentBp,
      amountPaisa: row.amountPaisa,
      appliesTo: row.appliesTo,
      reason: row.reason,
      effectiveFrom: dbDateToCivil(row.effectiveFrom),
      effectiveTo: row.effectiveTo === null ? null : dbDateToCivil(row.effectiveTo),
    };
    if (!discountCoversPeriod(spec, period)) continue;
    const list = discountsByStudent.get(row.studentId) ?? [];
    list.push(spec);
    discountsByStudent.set(row.studentId, list);
  }

  // -- Compose ---------------------------------------------------------------
  interface MonthlyItemRow {
    id: string;
    itemType: NonNullable<DiscountSpec["appliesTo"]>;
    label: string;
    amountPaisa: bigint;
  }
  const itemCache = new Map<string, MonthlyItemRow[]>();
  async function monthlyItemsOf(structureId: string): Promise<MonthlyItemRow[]> {
    const cached = itemCache.get(structureId);
    if (cached !== undefined) return cached;
    const items = await tx.feeStructureItem.findMany({
      where: { feeStructureId: structureId, recurrence: "monthly" },
      orderBy: { createdAt: "asc" },
      select: { id: true, itemType: true, label: true, amountPaisa: true },
    });
    itemCache.set(structureId, items);
    return items;
  }

  interface Billable {
    enrollment: (typeof candidates)[number];
    composed: ComposedInvoice;
  }
  const billables: Billable[] = [];
  let noStructure = 0;
  let alreadyInvoiced = 0;

  for (const enrollment of candidates) {
    if (invoiced.has(enrollment.studentId)) {
      alreadyInvoiced += 1;
      continue;
    }
    const structureId = pickStructure(
      structureCandidates,
      enrollment,
      period,
      assignmentByEnrollment.get(enrollment.id) ?? null,
    );
    if (structureId === null) {
      noStructure += 1;
      continue;
    }
    const items = await monthlyItemsOf(structureId);
    const composed = composeMonthlyInvoice({
      items: items.map((item) => ({
        structureItemId: item.id,
        itemType: item.itemType,
        label: item.label,
        amountPaisa: item.amountPaisa,
      })),
      discounts: discountsByStudent.get(enrollment.studentId) ?? [],
      period,
      enrolledOn: dbDateToCivil(enrollment.enrolledOn),
      proration: settings.proration,
    });
    if (composed === null) {
      noStructure += 1; // resolved set empty -> nothing billed (08 §1.4.2)
      continue;
    }
    billables.push({ enrollment, composed });
  }

  if (billables.length === 0) {
    return {
      lastEnrollmentId,
      created: 0,
      alreadyInvoiced,
      noStructure,
      creditApplied: 0n,
    };
  }

  // -- Advance-credit remainders (02 §6.6, oldest recorded_at first) ---------
  const billableStudentIds = billables.map((b) => b.enrollment.studentId);
  const payments = await tx.feePayment.findMany({
    where: { studentId: { in: billableStudentIds }, status: "confirmed" },
    orderBy: { recordedAt: "asc" },
    select: { id: true, studentId: true, amountPaisa: true },
  });
  const allocationSums = await tx.paymentAllocation.groupBy({
    by: ["paymentId"],
    where: { paymentId: { in: payments.map((p) => p.id) } },
    _sum: { amountPaisa: true },
  });
  const allocatedByPayment = new Map(
    allocationSums.map((row) => [row.paymentId, row._sum.amountPaisa ?? 0n]),
  );
  const remaindersByStudent = new Map<string, PaymentRemainder[]>();
  for (const payment of payments) {
    const remaining =
      payment.amountPaisa - (allocatedByPayment.get(payment.id) ?? 0n);
    if (remaining <= 0n) continue;
    const list = remaindersByStudent.get(payment.studentId) ?? [];
    list.push({ paymentId: payment.id, remainingPaisa: remaining });
    remaindersByStudent.set(payment.studentId, list);
  }

  // -- Row-version budget + inserts ------------------------------------------
  interface PlannedAllocation {
    paymentId: string;
    amountPaisa: bigint;
  }
  const plans = billables.map((billable) => {
    const remainders =
      remaindersByStudent.get(billable.enrollment.studentId) ?? [];
    const allocations: PlannedAllocation[] = [];
    let toCover = billable.composed.netPaisa;
    for (const remainder of remainders) {
      if (toCover <= 0n) break;
      const take =
        remainder.remainingPaisa < toCover ? remainder.remainingPaisa : toCover;
      if (take <= 0n) continue;
      allocations.push({ paymentId: remainder.paymentId, amountPaisa: take });
      remainder.remainingPaisa -= take;
      toCover -= take;
    }
    return { ...billable, allocations };
  });

  const totalRows = plans.reduce(
    (sum, plan) =>
      sum +
      1 + // invoice
      plan.composed.charges.length +
      plan.composed.discounts.length +
      plan.allocations.length,
    0,
  );
  const rowVersions = await allocateRowVersions(tx, ctx.instituteId, totalRows);
  let versionIndex = 0;
  const nextStamp = () => {
    const rowVersion = rowVersions[versionIndex];
    versionIndex += 1;
    if (rowVersion === undefined) {
      throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
    }
    return syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId });
  };

  const dueDate = addDaysCivil(period, Math.max(settings.feeDueDay, 1) - 1);
  let creditApplied = 0n;

  for (const plan of plans) {
    // Business checks passed — only now consume an invoice number (ADR-3).
    const invoiceNo = await allocateBusinessNumber(tx, ctx.instituteId, "invoice");
    const invoiceId = newId();
    const paidPaisa = plan.allocations.reduce(
      (sum, allocation) => sum + allocation.amountPaisa,
      0n,
    );
    creditApplied += paidPaisa;

    await tx.feeInvoice.create({
      data: {
        id: invoiceId,
        studentId: plan.enrollment.studentId,
        enrollmentId: plan.enrollment.id,
        invoiceNo,
        period: civilToDbDate(period),
        dueDate: civilToDbDate(dueDate),
        grossPaisa: plan.composed.grossPaisa,
        discountPaisa: plan.composed.discountPaisa,
        finePaisa: 0n,
        netPaisa: plan.composed.netPaisa,
        paidPaisa,
        status: deriveInvoiceStatus(plan.composed.netPaisa, paidPaisa),
        ...nextStamp(),
      } as Prisma.FeeInvoiceUncheckedCreateInput,
    });

    for (const charge of plan.composed.charges) {
      await tx.feeInvoiceItem.create({
        data: {
          id: newId(),
          invoiceId,
          lineType: "charge",
          label: charge.label,
          amountPaisa: charge.amountPaisa,
          structureItemId: charge.structureItemId,
          ...nextStamp(),
        } as Prisma.FeeInvoiceItemUncheckedCreateInput,
      });
    }
    for (const discount of plan.composed.discounts) {
      await tx.feeInvoiceItem.create({
        data: {
          id: newId(),
          invoiceId,
          lineType: "discount",
          label: discount.label,
          amountPaisa: discount.amountPaisa,
          discountId: discount.discountId,
          ...nextStamp(),
        } as Prisma.FeeInvoiceItemUncheckedCreateInput,
      });
    }
    for (const allocation of plan.allocations) {
      await tx.paymentAllocation.create({
        data: {
          id: newId(),
          paymentId: allocation.paymentId,
          invoiceId,
          amountPaisa: allocation.amountPaisa,
          ...nextStamp(),
        } as Prisma.PaymentAllocationUncheckedCreateInput,
      });
    }
  }

  return {
    lastEnrollmentId,
    created: plans.length,
    alreadyInvoiced,
    noStructure,
    creditApplied,
  };
}

/**
 * Generate the monthly dues of one institute for `period` (first-of-month
 * civil date). Safe to call repeatedly — see the module header. Used by the
 * cron job orchestrator; also directly callable for manual re-runs.
 */
export async function generateMonthlyDuesForInstitute(
  instituteId: string,
  period: CivilDate,
  settings: DuesGenerationSettings,
  requestId: string,
): Promise<DuesRunStats> {
  const ctx = jobTenantContext(instituteId, requestId);

  // The billing month's period row exists (open) before any invoice does —
  // finance_periods rows are auto-created open per period (08 §2.5).
  await withTenantTransaction(ctx, (tx) => ensureFinancePeriod(tx, ctx, period));

  const stats: DuesRunStats = {
    invoicesCreated: 0,
    alreadyInvoiced: 0,
    noStructure: 0,
    creditAppliedPaisa: "0",
    pages: 0,
  };
  let creditApplied = 0n;
  let cursor: string | null = null;

  for (;;) {
    const outcome: PageOutcome = await withSerializableTenantTransaction(
      ctx,
      (tx) => generatePage(tx, ctx, period, settings, cursor),
      { timeout: 60_000 },
    );
    if (outcome.lastEnrollmentId === null) break;
    stats.pages += 1;
    stats.invoicesCreated += outcome.created;
    stats.alreadyInvoiced += outcome.alreadyInvoiced;
    stats.noStructure += outcome.noStructure;
    creditApplied += outcome.creditApplied;
    cursor = outcome.lastEnrollmentId;
  }
  stats.creditAppliedPaisa = creditApplied.toString();

  // One audit row + one admin digest event per run (09 §3.1) — not one per
  // invoice; the invoices themselves are the ledger.
  if (stats.invoicesCreated > 0) {
    await withTenantTransaction(ctx, async (tx) => {
      const periodRow = await tx.financePeriod.findFirst({
        where: { period: civilToDbDate(period) },
        select: { id: true },
      });
      const periodEntityId = periodRow?.id ?? newId();
      await writeAudit(tx, ctx, {
        action: "fees.invoices.generated",
        entityType: "finance_period",
        entityId: periodEntityId,
        after: { period, ...stats },
      });
      await emitEvent(tx, instituteId, {
        eventType: "fees.invoice.generated",
        entityType: "finance_period",
        entityId: periodEntityId,
        payload: { period, invoicesCreated: stats.invoicesCreated },
        dedupeKey: `fees.dues:${period.slice(0, 7)}`,
      });
    });
  }

  return stats;
}
