import "server-only";

import type { Prisma } from "@prisma/client";

import { toCivilDate, monthRange } from "@/lib/dates";
import { AppError, forbiddenError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import {
  planAllocations,
  type AllocatableInvoice,
  type AllocationPlan,
} from "@/lib/fee-allocation";
import type { Hlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import { paisaFromJSON, paisaToJSON, type Paisa } from "@/lib/money";
import {
  DUPLICATE_PAYMENT_WINDOW_DAYS,
  HELD_REASONS,
  toRowVersionString,
} from "@/lib/sync-protocol";
import type {
  RecordPaymentArgs,
  RecordPaymentEffects,
  ResolveHeldPaymentInput,
  VoidPaymentInput,
} from "@/features/fees/schemas/payments";
import {
  withSerializableTenantTransaction,
  type TenantTransaction,
} from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { serverHlc } from "@/server/services/academic/hlc";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import {
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Payments core (08 §1.6–§1.12, sync-decision §6 — the EXACT money rules).
 *
 * Invariants this module preserves, verbatim from the binding docs:
 * - `fee_payments` are APPEND-ONLY cash facts (ADR-6): no UPDATE of amounts,
 *   no DELETE ever — the grant level enforces it (02 §1.3) and every
 *   correction here is a compensating `payment_voids` row.
 * - Advance credit is DERIVED (02 §6.6/§6.7): credit ≡ Σ confirmed payments
 *   − Σ allocations. There is no credits table; nothing here writes one.
 * - Receipt numbers are gapless per institute (ADR-3/sync §6.3): allocated
 *   via `UPDATE … RETURNING` inside the payment transaction, ONLY after
 *   every business check passed — a rejected or held payment never consumes
 *   a number.
 * - Suspected cross-device duplicates are HELD (sync §6, G1): persisted with
 *   `status='held'`, no receipt number, no allocations; resolution is an
 *   explicit admin action.
 * - All entry points run SERIALIZABLE (03 §5.3): the rebase handler through
 *   its `serializable: true` registration, the Server-Action services below
 *   through `withSerializableTenantTransaction`.
 */

/* -------------------------------------------------------------------------- *
 * Shared helpers
 * -------------------------------------------------------------------------- */

/** ADR-5 gate (same local pattern as the teachers service). */
function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

const OPEN_INVOICE_STATUSES = ["issued", "partially_paid"] as const;

interface InvoiceRow {
  id: string;
  status: string;
  netPaisa: bigint;
  paidPaisa: bigint;
  dueDate: Date;
  createdAt: Date;
}

function toAllocatable(row: InvoiceRow): AllocatableInvoice {
  return {
    id: row.id,
    status: row.status,
    netPaisa: row.netPaisa,
    paidPaisa: row.paidPaisa,
    dueDate: row.dueDate.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

const INVOICE_SELECT = {
  id: true,
  status: true,
  netPaisa: true,
  paidPaisa: true,
  dueDate: true,
  createdAt: true,
} as const;

async function openInvoicesOf(
  tx: TenantTransaction,
  studentId: string,
): Promise<AllocatableInvoice[]> {
  const rows = await tx.feeInvoice.findMany({
    where: { studentId, status: { in: [...OPEN_INVOICE_STATUSES] } },
    select: INVOICE_SELECT,
  });
  return rows.map(toAllocatable);
}

type FeeInvoiceStatusLiteral = "issued" | "partially_paid" | "paid" | "cancelled";

/** Recompute an invoice status from paid vs net (void/reopen path, 02 §6.7). */
function invoiceStatusFor(
  paidPaisa: Paisa,
  netPaisa: Paisa,
): FeeInvoiceStatusLiteral {
  if (paidPaisa <= 0n) return "issued";
  return paidPaisa >= netPaisa ? "paid" : "partially_paid";
}

const civilToDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

async function instituteTimezone(tx: TenantTransaction): Promise<string> {
  const settings = await tx.instituteSettings.findFirst({
    select: { timezone: true },
  });
  return settings?.timezone ?? "Asia/Karachi";
}

/**
 * Closed-period guard, reconciling 08 §1.11 (client blocks entry into a
 * closed month) with §1.12 ("sync payment arriving after month close is
 * applied normally — never reject cash facts"): the payment is rejected ONLY
 * when the finance period was already closed at capture time
 * (`closed_at ≤ collected_at`) — i.e. someone bypassed the local guard and
 * dated a payment INTO a closed month. Cash captured while the month was
 * still open applies normally however late it syncs; `recorded_at` (server
 * clock) posts it into the current open period and the reconciliation report
 * lists it as a cross-period posting.
 */
async function assertPeriodOpenAtCapture(
  tx: TenantTransaction,
  collectedAt: Date,
): Promise<void> {
  const timezone = await instituteTimezone(tx);
  const civil = toCivilDate(collectedAt, timezone);
  const periodStart = monthRange(civil).start;
  const period = await tx.financePeriod.findFirst({
    where: { period: civilToDbDate(periodStart) },
    select: { status: true, closedAt: true },
  });
  if (
    period !== null &&
    period.status === "closed" &&
    (period.closedAt === null || collectedAt >= period.closedAt)
  ) {
    throw new AppError(
      "FEE_PERIOD_CLOSED",
      `The finance period ${periodStart.slice(0, 7)} is closed — payments can no longer be dated into it.`,
      409,
    );
  }
}

/* -------------------------------------------------------------------------- *
 * fees.recordPayment core (called ONLY by the rebase handler — 03 §1.1)
 * -------------------------------------------------------------------------- */

export interface RecordPaymentApplyContext {
  tenant: TenantContext;
  /** Registered `sync_devices.id` of the pushing device. */
  deviceId: string;
  /** Future-clamped capture HLC (stamps every touched row). */
  clampedHlc: Hlc;
  /** Server apply instant — `recorded_at`, the financial ordering clock. */
  serverNow: Date;
}

export type RecordPaymentOutcome =
  | { kind: "applied"; effects: RecordPaymentEffects }
  | {
      kind: "replayed";
      effects: Record<string, unknown>;
      held: false;
    }
  | { kind: "replayed"; held: true; reason: string }
  | { kind: "held"; reason: string };

/** Replay-by-`paymentId` effects (secondary idempotency guard, sync §5). */
async function replayEffects(
  tx: TenantTransaction,
  payment: {
    id: string;
    amountPaisa: bigint;
    receiptNo: string | null;
  },
): Promise<Record<string, unknown>> {
  const allocations = await tx.paymentAllocation.findMany({
    where: { paymentId: payment.id },
    select: { id: true, invoiceId: true, amountPaisa: true },
    orderBy: { createdAt: "asc" },
  });
  const invoices = await tx.feeInvoice.findMany({
    where: { id: { in: allocations.map((a) => a.invoiceId) } },
    select: { id: true, status: true, paidPaisa: true },
  });
  const allocated = allocations.reduce((sum, a) => sum + a.amountPaisa, 0n);
  return {
    alreadyExisted: true,
    ...(payment.receiptNo === null ? {} : { receiptNo: payment.receiptNo }),
    allocations: allocations.map((a) => ({
      id: a.id,
      invoiceId: a.invoiceId,
      amountPaisa: paisaToJSON(a.amountPaisa),
    })),
    invoiceStatuses: Object.fromEntries(
      invoices.map((invoice) => [
        invoice.id,
        { status: invoice.status, paidPaisa: paisaToJSON(invoice.paidPaisa) },
      ]),
    ),
    creditRemainderPaisa: paisaToJSON(payment.amountPaisa - allocated),
    rowVersions: [],
  };
}

/**
 * Apply one `fees.recordPayment` mutation against CURRENT state, inside the
 * push core's SERIALIZABLE transaction. Business checks BEFORE any number
 * allocation; held path consumes nothing.
 */
export async function applyRecordPayment(
  tx: TenantTransaction,
  ctx: RecordPaymentApplyContext,
  args: RecordPaymentArgs,
): Promise<RecordPaymentOutcome> {
  const { tenant } = ctx;
  const amount = paisaFromJSON(args.amountPaisa);
  const collectedAt = new Date(args.collectedAt);

  // Secondary idempotency guard: the client-minted payment UUID (ADR-3).
  // The engine's (deviceId, mutationId) dedupe answers straight replays;
  // this covers a re-enqueued capture under a fresh mutation id.
  const existing = await tx.feePayment.findFirst({
    where: { id: args.paymentId },
    select: {
      id: true,
      status: true,
      receiptNo: true,
      amountPaisa: true,
      heldReason: true,
    },
  });
  if (existing !== null) {
    if (existing.status === "held") {
      return {
        kind: "replayed",
        held: true,
        reason: existing.heldReason ?? HELD_REASONS.FEE_POSSIBLE_DUPLICATE,
      };
    }
    return {
      kind: "replayed",
      held: false,
      effects: await replayEffects(tx, existing),
    };
  }

  // ── Business checks (all BEFORE the gapless number is touched) ──────────
  if (amount <= 0n) {
    throw new AppError(
      "FEE_AMOUNT_INVALID",
      "Payment amount must be greater than zero.",
      400,
    );
  }

  const student = await tx.student.findFirst({
    where: { id: args.studentId, deletedAt: null },
    select: { status: true },
  });
  if (student === null) {
    throw new AppError("FEE_STUDENT_NOT_FOUND", "Student not found.", 404);
  }
  if (student.status !== "active") {
    throw new AppError(
      "FEE_STUDENT_NOT_ACTIVE",
      "Payments can only be collected for active students.",
      409,
    );
  }

  if (args.intendedInvoiceId !== undefined) {
    const intended = await tx.feeInvoice.findFirst({
      where: { id: args.intendedInvoiceId, studentId: args.studentId },
      select: { id: true },
    });
    if (intended === null) {
      throw new AppError(
        "FEE_INVOICE_NOT_FOUND",
        "The pinned invoice does not exist for this student.",
        404,
      );
    }
  }

  await assertPeriodOpenAtCapture(tx, collectedAt);

  // ── Cross-device duplicate detection (sync §6.3, G1) ────────────────────
  // Same student + same amount from a DIFFERENT device with capture times
  // within the 7-day window → held. Facts are never rejected: the payment
  // persists, consumes NO receipt number and allocates NOTHING until an
  // admin confirms or refunds it (08 §1.10).
  const windowMs = DUPLICATE_PAYMENT_WINDOW_DAYS * 24 * 60 * 60 * 1_000;
  const duplicate = await tx.feePayment.findFirst({
    where: {
      studentId: args.studentId,
      amountPaisa: amount,
      status: "confirmed",
      id: { not: args.paymentId },
      OR: [{ deviceId: null }, { deviceId: { not: ctx.deviceId } }],
      collectedAt: {
        gte: new Date(collectedAt.getTime() - windowMs),
        lte: new Date(collectedAt.getTime() + windowMs),
      },
    },
    select: { id: true },
  });

  if (duplicate !== null) {
    const [rowVersion] = await allocateRowVersions(tx, tenant.instituteId, 1);
    await tx.feePayment.create({
      data: {
        id: args.paymentId,
        studentId: args.studentId,
        intendedInvoiceId: args.intendedInvoiceId ?? null,
        amountPaisa: amount,
        method: args.method,
        status: "held",
        heldReason: HELD_REASONS.FEE_POSSIBLE_DUPLICATE,
        receiptNo: null,
        provisionalReceiptNo: args.provisionalNo,
        collectedAt,
        recordedAt: ctx.serverNow,
        deviceId: ctx.deviceId,
        notes: args.note ?? null,
        ...syncCreateStamp({
          rowVersion: rowVersion as bigint,
          hlc: ctx.clampedHlc,
          actor: tenant.userId,
        }),
      } as Prisma.FeePaymentUncheckedCreateInput,
    });
    await writeAudit(tx, tenant, {
      action: "fees.payment.held",
      entityType: "fee_payment",
      entityId: args.paymentId,
      after: {
        amount_paisa: args.amountPaisa,
        student_id: args.studentId,
        method: args.method,
        held_reason: HELD_REASONS.FEE_POSSIBLE_DUPLICATE,
        suspected_duplicate_of: duplicate.id,
        provisional_receipt_no: args.provisionalNo,
      },
      source: "sync",
    });
    return { kind: "held", reason: HELD_REASONS.FEE_POSSIBLE_DUPLICATE };
  }

  // ── Clean path: gapless receipt number, payment fact, allocations ───────
  const receiptNo = await allocateBusinessNumber(
    tx,
    tenant.instituteId,
    "receipt",
  );

  const invoices = await openInvoicesOf(tx, args.studentId);
  const plan = planAllocations(amount, invoices, args.intendedInvoiceId);

  const rowVersions = await allocateRowVersions(
    tx,
    tenant.instituteId,
    1 + plan.lines.length * 2,
  );
  let versionIndex = 0;
  const nextRowVersion = (): bigint => {
    const value = rowVersions[versionIndex];
    versionIndex += 1;
    if (value === undefined) {
      throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
    }
    return value;
  };
  const stampNew = () =>
    syncCreateStamp({
      rowVersion: nextRowVersion(),
      hlc: ctx.clampedHlc,
      actor: tenant.userId,
    });
  const stampTouch = () =>
    syncUpdateStamp({
      rowVersion: nextRowVersion(),
      hlc: ctx.clampedHlc,
      actor: tenant.userId,
    });

  await tx.feePayment.create({
    data: {
      id: args.paymentId,
      studentId: args.studentId,
      intendedInvoiceId: args.intendedInvoiceId ?? null,
      amountPaisa: amount,
      method: args.method,
      status: "confirmed",
      receiptNo,
      provisionalReceiptNo: args.provisionalNo,
      collectedAt,
      recordedAt: ctx.serverNow,
      deviceId: ctx.deviceId,
      notes: args.note ?? null,
      ...stampNew(),
    } as Prisma.FeePaymentUncheckedCreateInput,
  });

  const allocationEffects: RecordPaymentEffects["allocations"] = [];
  const invoiceStatuses: RecordPaymentEffects["invoiceStatuses"] = {};
  for (const line of plan.lines) {
    const allocationId = newId();
    await tx.paymentAllocation.create({
      data: {
        id: allocationId,
        paymentId: args.paymentId,
        invoiceId: line.invoiceId,
        amountPaisa: line.amountPaisa,
        ...stampNew(),
      } as Prisma.PaymentAllocationUncheckedCreateInput,
    });
    await tx.feeInvoice.update({
      where: { id: line.invoiceId },
      data: {
        paidPaisa: line.paidPaisaAfter,
        status: line.statusAfter,
        ...stampTouch(),
      },
    });
    allocationEffects.push({
      id: allocationId,
      invoiceId: line.invoiceId,
      amountPaisa: paisaToJSON(line.amountPaisa),
    });
    invoiceStatuses[line.invoiceId] = {
      status: line.statusAfter,
      paidPaisa: paisaToJSON(line.paidPaisaAfter),
    };
  }

  await writeAudit(tx, tenant, {
    action: "fees.payment.recorded",
    entityType: "fee_payment",
    entityId: args.paymentId,
    after: {
      receipt_no: receiptNo,
      provisional_receipt_no: args.provisionalNo,
      amount_paisa: args.amountPaisa,
      student_id: args.studentId,
      method: args.method,
      intended_invoice_id: args.intendedInvoiceId ?? null,
      allocations: allocationEffects.length,
      credit_remainder_paisa: paisaToJSON(plan.creditRemainderPaisa),
    },
    source: "sync",
  });

  return {
    kind: "applied",
    effects: {
      receiptNo,
      allocations: allocationEffects,
      invoiceStatuses,
      creditRemainderPaisa: paisaToJSON(plan.creditRemainderPaisa),
      rowVersions: rowVersions.map(toRowVersionString),
    },
  };
}

/* -------------------------------------------------------------------------- *
 * voidPayment — online-only Server Action service (08 §1.12, 02 §6.7)
 * -------------------------------------------------------------------------- */

export interface VoidedPayment {
  paymentId: string;
  studentId: string;
  /** Retained on the payment — the gapless book shows a VOID entry. */
  receiptNo: string | null;
  /** Invoices whose paid/status reverted (they reopen). */
  reopenedInvoices: { invoiceId: string; status: string; paidPaisa: string }[];
}

/**
 * Void a confirmed (numbered) payment: ONE serializable transaction inserts
 * the compensating `payment_voids` row, flips the payment to `voided`
 * (receipt number RETAINED — reprints render the VOIDED watermark), deletes
 * the payment's `payment_allocations` while decrementing each touched
 * invoice's `paid_paisa`, and recomputes invoice statuses. Because advance
 * credit is only ever this payment's unallocated remainder, credit reverses
 * with the same allocation deletion — no chain-walking (02 §6.7).
 */
export async function voidPayment(
  ctx: TenantContext,
  input: VoidPaymentInput,
): Promise<VoidedPayment> {
  requirePermission(ctx, "fees:approve");

  return withSerializableTenantTransaction(ctx, async (tx) => {
    const payment = await tx.feePayment.findFirst({
      where: { id: input.paymentId },
      select: { id: true, status: true, receiptNo: true, studentId: true },
    });
    if (payment === null) {
      throw new AppError("FEE_PAYMENT_NOT_FOUND", "Payment not found.", 404);
    }
    if (payment.status === "voided") {
      throw new AppError(
        "FEE_RECEIPT_ALREADY_VOIDED",
        "This payment is already voided.",
        409,
      );
    }
    if (payment.status === "held") {
      throw new AppError(
        "FEE_PAYMENT_HELD",
        "This payment is held for duplicate review — resolve it (confirm or reject) instead of voiding.",
        409,
      );
    }

    const allocations = await tx.paymentAllocation.findMany({
      where: { paymentId: payment.id },
      select: { id: true, invoiceId: true, amountPaisa: true },
    });

    // payment update + void insert + one update per touched invoice.
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      2 + allocations.length,
    );
    let versionIndex = 0;
    const nextRowVersion = (): bigint => {
      const value = rowVersions[versionIndex];
      versionIndex += 1;
      if (value === undefined) {
        throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
      }
      return value;
    };
    const hlc = serverHlc();

    await tx.paymentVoid.create({
      data: {
        id: newId(),
        paymentId: payment.id,
        reason: input.reason,
        approvedBy: ctx.userId,
        ...syncCreateStamp({ rowVersion: nextRowVersion(), hlc, actor: ctx.userId }),
      } as Prisma.PaymentVoidUncheckedCreateInput,
    });
    await tx.feePayment.update({
      where: { id: payment.id },
      data: {
        status: "voided",
        ...syncUpdateStamp({ rowVersion: nextRowVersion(), hlc, actor: ctx.userId }),
      },
    });

    const reopened: VoidedPayment["reopenedInvoices"] = [];
    for (const allocation of allocations) {
      const invoice = await tx.feeInvoice.findFirst({
        where: { id: allocation.invoiceId },
        select: { id: true, netPaisa: true, paidPaisa: true, status: true },
      });
      if (invoice === null) {
        throw new AppError(
          "INT_ALLOCATION_ORPHANED",
          `payment_allocations row ${allocation.id} references a missing invoice.`,
          500,
        );
      }
      const paidAfter = invoice.paidPaisa - allocation.amountPaisa;
      if (paidAfter < 0n) {
        throw new AppError(
          "INT_ALLOCATION_INVARIANT",
          `Voiding would drive invoice ${invoice.id} paid_paisa negative.`,
          500,
        );
      }
      const status =
        invoice.status === "cancelled"
          ? "cancelled"
          : invoiceStatusFor(paidAfter, invoice.netPaisa);
      await tx.feeInvoice.update({
        where: { id: invoice.id },
        data: {
          paidPaisa: paidAfter,
          status,
          ...syncUpdateStamp({ rowVersion: nextRowVersion(), hlc, actor: ctx.userId }),
        },
      });
      reopened.push({
        invoiceId: invoice.id,
        status,
        paidPaisa: paisaToJSON(paidAfter),
      });
    }

    // Compensating deletion: the ONLY path that removes allocation rows
    // (02 §6.7). Mirrors converge via payment status + invoice re-stamps.
    await tx.paymentAllocation.deleteMany({
      where: { paymentId: payment.id },
    });

    await writeAudit(tx, ctx, {
      action: "fees.payment.voided",
      entityType: "fee_payment",
      entityId: payment.id,
      before: { status: "confirmed", receipt_no: payment.receiptNo },
      after: {
        status: "voided",
        reason: input.reason,
        allocations_removed: allocations.length,
        reopened_invoices: reopened.map((r) => r.invoiceId),
      },
    });

    return {
      paymentId: payment.id,
      studentId: payment.studentId,
      receiptNo: payment.receiptNo,
      reopenedInvoices: reopened,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * resolveHeldPayment — online-only Server Action service (08 §1.10)
 * -------------------------------------------------------------------------- */

export interface ResolvedHeldPayment {
  paymentId: string;
  studentId: string;
  resolution: "confirm" | "reject";
  /** Allocated AT CONFIRMATION (sync §6 G1); never present on reject. */
  receiptNo?: string;
  allocations: { invoiceId: string; amountPaisa: string }[];
  creditRemainderPaisa: string;
}

/**
 * Resolve a held (suspected-duplicate) payment:
 * - `confirm` — the cash was real: allocate the receipt number NOW (the next
 *   gapless value, ordered by resolution time), run the normal allocation
 *   engine, flip to `confirmed`.
 * - `reject` — it WAS a duplicate: compensating `payment_voids` row + status
 *   `voided`, NEVER numbered (no sequence gap), nothing allocated. The money
 *   row itself is never deleted (ADR-6).
 */
export async function resolveHeldPayment(
  ctx: TenantContext,
  input: ResolveHeldPaymentInput,
): Promise<ResolvedHeldPayment> {
  requirePermission(ctx, "fees:approve");

  return withSerializableTenantTransaction(ctx, async (tx) => {
    const payment = await tx.feePayment.findFirst({
      where: { id: input.paymentId },
      select: {
        id: true,
        status: true,
        studentId: true,
        amountPaisa: true,
        intendedInvoiceId: true,
      },
    });
    if (payment === null) {
      throw new AppError("FEE_PAYMENT_NOT_FOUND", "Payment not found.", 404);
    }
    if (payment.status !== "held") {
      throw new AppError(
        "FEE_HOLD_ALREADY_RESOLVED",
        "This payment is not awaiting duplicate review.",
        409,
      );
    }

    const hlc = serverHlc();

    if (input.resolution === "reject") {
      const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 2);
      await tx.paymentVoid.create({
        data: {
          id: newId(),
          paymentId: payment.id,
          reason: input.note ?? "Held duplicate rejected",
          approvedBy: ctx.userId,
          ...syncCreateStamp({
            rowVersion: rowVersions[0] as bigint,
            hlc,
            actor: ctx.userId,
          }),
        } as Prisma.PaymentVoidUncheckedCreateInput,
      });
      await tx.feePayment.update({
        where: { id: payment.id },
        data: {
          status: "voided",
          heldResolvedBy: ctx.userId,
          heldResolvedAt: new Date(),
          ...syncUpdateStamp({
            rowVersion: rowVersions[1] as bigint,
            hlc,
            actor: ctx.userId,
          }),
        },
      });
      await writeAudit(tx, ctx, {
        action: "fees.payment.held_rejected",
        entityType: "fee_payment",
        entityId: payment.id,
        before: { status: "held" },
        after: { status: "voided", note: input.note ?? null },
      });
      return {
        paymentId: payment.id,
        studentId: payment.studentId,
        resolution: "reject",
        allocations: [],
        creditRemainderPaisa: paisaToJSON(payment.amountPaisa),
      };
    }

    // confirm: number NOW, then the normal allocation engine.
    const receiptNo = await allocateBusinessNumber(
      tx,
      ctx.instituteId,
      "receipt",
    );
    const invoices = await openInvoicesOf(tx, payment.studentId);
    const plan: AllocationPlan = planAllocations(
      payment.amountPaisa,
      invoices,
      payment.intendedInvoiceId ?? undefined,
    );

    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      1 + plan.lines.length * 2,
    );
    let versionIndex = 0;
    const nextRowVersion = (): bigint => {
      const value = rowVersions[versionIndex];
      versionIndex += 1;
      if (value === undefined) {
        throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
      }
      return value;
    };

    await tx.feePayment.update({
      where: { id: payment.id },
      data: {
        status: "confirmed",
        receiptNo,
        heldResolvedBy: ctx.userId,
        heldResolvedAt: new Date(),
        ...syncUpdateStamp({ rowVersion: nextRowVersion(), hlc, actor: ctx.userId }),
      },
    });

    const allocations: ResolvedHeldPayment["allocations"] = [];
    for (const line of plan.lines) {
      await tx.paymentAllocation.create({
        data: {
          id: newId(),
          paymentId: payment.id,
          invoiceId: line.invoiceId,
          amountPaisa: line.amountPaisa,
          ...syncCreateStamp({ rowVersion: nextRowVersion(), hlc, actor: ctx.userId }),
        } as Prisma.PaymentAllocationUncheckedCreateInput,
      });
      await tx.feeInvoice.update({
        where: { id: line.invoiceId },
        data: {
          paidPaisa: line.paidPaisaAfter,
          status: line.statusAfter,
          ...syncUpdateStamp({ rowVersion: nextRowVersion(), hlc, actor: ctx.userId }),
        },
      });
      allocations.push({
        invoiceId: line.invoiceId,
        amountPaisa: paisaToJSON(line.amountPaisa),
      });
    }

    await writeAudit(tx, ctx, {
      action: "fees.payment.held_confirmed",
      entityType: "fee_payment",
      entityId: payment.id,
      before: { status: "held" },
      after: {
        status: "confirmed",
        receipt_no: receiptNo,
        allocations: allocations.length,
        credit_remainder_paisa: paisaToJSON(plan.creditRemainderPaisa),
        note: input.note ?? null,
      },
    });

    return {
      paymentId: payment.id,
      studentId: payment.studentId,
      resolution: "confirm",
      receiptNo,
      allocations,
      creditRemainderPaisa: paisaToJSON(plan.creditRemainderPaisa),
    };
  });
}
