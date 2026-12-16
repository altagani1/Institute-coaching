import type { Prisma } from "@prisma/client";

import {
  applyDiscountSchema,
  applyScholarshipSchema,
  createFeeStructureSchema,
  endDiscountSchema,
  updateFeeStructureSchema,
  type ApplyDiscountInput,
  type ApplyScholarshipInput,
  type CreateFeeStructureInput,
  type DiscountReason,
  type EndDiscountInput,
  type UpdateFeeStructureInput,
} from "@/features/fees/schemas/billing";
import { asCivilDate, compareCivil, type CivilDate } from "@/lib/dates";
import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit";
import {
  pickStructure,
  type StructureCandidate,
} from "@/server/services/fees/billing-rules";
import {
  civilToDbDate,
  dbDateToCivil,
  requirePermission,
} from "@/server/services/fees/billing-shared";
import {
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Fee structures + discounts — the R-category pricing surface (08 §1.2,
 * sync spec §4): ONLINE-ONLY edits, effective-dated rows. A structure's
 * amounts are NEVER updated in place; repricing inserts a new row effective
 * from a later date and links `superseded_by` on the old one, so issued
 * invoices keep pointing at the prices that produced them.
 *
 * Permissions: 08 §1.11 is the ruling row — receptionists (who do hold
 * `fees:create` for payment capture) cannot touch structures or discounts.
 * Structures gate on `fees:update`, discounts/scholarships on `fees:approve`
 * (ADR-5: both admin-only).
 */

/* -------------------------------------------------------------------------- *
 * resolveStructureFor — which structure bills enrollment E at period P
 * -------------------------------------------------------------------------- */

export interface ResolvableEnrollment {
  id: string;
  classId: string;
  batchId: string;
}

/**
 * DB-facing form of 08 §1.3 step 1 (the pure rule is
 * `billing-rules.pickStructure`): explicit assignment pin, then
 * (class, batch) -> (class) -> institute default, each "effective at P".
 */
export async function resolveStructureFor(
  tx: TenantTransaction,
  enrollment: ResolvableEnrollment,
  period: CivilDate,
): Promise<string | null> {
  const assignment = await tx.studentFeeAssignment.findFirst({
    where: { enrollmentId: enrollment.id },
    select: { feeStructureId: true },
  });
  const rows = await tx.feeStructure.findMany({
    where: { effectiveFrom: { lte: civilToDbDate(period) } },
    select: { id: true, classId: true, batchId: true, effectiveFrom: true },
  });
  const candidates: StructureCandidate[] = rows.map((row) => ({
    id: row.id,
    classId: row.classId,
    batchId: row.batchId,
    effectiveFrom: dbDateToCivil(row.effectiveFrom),
  }));
  return pickStructure(
    candidates,
    enrollment,
    period,
    assignment?.feeStructureId ?? null,
  );
}

/* -------------------------------------------------------------------------- *
 * createFeeStructure / updateFeeStructure (03 §10.2; 08 §1.2)
 * -------------------------------------------------------------------------- */

export interface FeeStructureView {
  structureId: string;
  itemIds: string[];
}

async function insertStructureWithItems(
  tx: TenantTransaction,
  ctx: TenantContext,
  data: {
    name: string;
    classId: string | null;
    batchId: string | null;
    effectiveFrom: CivilDate;
    items: CreateFeeStructureInput["items"];
  },
): Promise<FeeStructureView> {
  // uq_fee_structures_scope backstops this pre-check under concurrency.
  const clash = await tx.feeStructure.findFirst({
    where: {
      classId: data.classId,
      batchId: data.batchId,
      effectiveFrom: civilToDbDate(data.effectiveFrom),
    },
    select: { id: true },
  });
  if (clash !== null) {
    throw new AppError(
      "FEE_STRUCTURE_OVERLAP",
      "A fee structure for this class/batch scope already starts on that date.",
      409,
    );
  }

  const rowVersions = await allocateRowVersions(
    tx,
    ctx.instituteId,
    1 + data.items.length,
  );
  const structureId = newId();
  const stampAt = (index: number) => ({
    rowVersion: rowVersions[index] ?? 0n,
    hlc: serverHlc(),
    actor: ctx.userId,
  });

  await tx.feeStructure.create({
    data: {
      id: structureId,
      name: data.name,
      classId: data.classId,
      batchId: data.batchId,
      effectiveFrom: civilToDbDate(data.effectiveFrom),
      ...syncCreateStamp(stampAt(0)),
    } as Prisma.FeeStructureUncheckedCreateInput,
  });

  const itemIds: string[] = [];
  for (const [index, item] of data.items.entries()) {
    const itemId = newId();
    itemIds.push(itemId);
    await tx.feeStructureItem.create({
      data: {
        id: itemId,
        feeStructureId: structureId,
        itemType: item.itemType,
        label: item.label,
        amountPaisa: BigInt(item.amountPaisa),
        recurrence: item.recurrence,
        ...syncCreateStamp(stampAt(1 + index)),
      } as Prisma.FeeStructureItemUncheckedCreateInput,
    });
  }

  return { structureId, itemIds };
}

export async function createFeeStructure(
  ctx: TenantContext,
  rawInput: CreateFeeStructureInput,
): Promise<FeeStructureView> {
  requirePermission(ctx, "fees:update");
  const input = createFeeStructureSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const created = await insertStructureWithItems(tx, ctx, {
      name: input.name,
      classId: input.classId,
      batchId: input.batchId,
      effectiveFrom: asCivilDate(input.effectiveFrom),
      items: input.items,
    });
    await writeAudit(tx, ctx, {
      action: "fees.structure.created",
      entityType: "fee_structure",
      entityId: created.structureId,
      after: {
        name: input.name,
        class_id: input.classId,
        batch_id: input.batchId,
        effective_from: input.effectiveFrom,
        items: input.items.length,
      },
    });
    return created;
  });
}

/**
 * Effective-dated repricing (08 §1.2): a NEW structure row in the same
 * scope, effective later, superseding the old one. Past periods keep billing
 * history intact; `resolveStructureFor` picks the new row from
 * `effectiveFrom` onward.
 */
export async function updateFeeStructure(
  ctx: TenantContext,
  rawInput: UpdateFeeStructureInput,
): Promise<FeeStructureView & { supersededStructureId: string }> {
  requirePermission(ctx, "fees:update");
  const input = updateFeeStructureSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const previous = await tx.feeStructure.findFirst({
      where: { id: input.structureId },
      select: {
        id: true,
        name: true,
        classId: true,
        batchId: true,
        effectiveFrom: true,
        supersededBy: true,
      },
    });
    if (previous === null) {
      throw notFoundError("FEE_STRUCTURE_NOT_FOUND", "Fee structure not found.");
    }
    if (previous.supersededBy !== null) {
      throw new AppError(
        "FEE_STRUCTURE_SUPERSEDED",
        "This structure was already repriced — edit the latest effective row.",
        409,
      );
    }
    if (
      compareCivil(
        asCivilDate(input.effectiveFrom),
        dbDateToCivil(previous.effectiveFrom),
      ) <= 0
    ) {
      throw new AppError(
        "FEE_STRUCTURE_OVERLAP",
        "The new pricing must take effect after the current row's effective date — past pricing is immutable.",
        409,
      );
    }

    const created = await insertStructureWithItems(tx, ctx, {
      name: input.name ?? previous.name,
      classId: previous.classId,
      batchId: previous.batchId,
      effectiveFrom: asCivilDate(input.effectiveFrom),
      items: input.items,
    });

    const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
    await tx.feeStructure.update({
      where: { id: previous.id },
      data: {
        supersededBy: created.structureId,
        ...syncUpdateStamp({
          rowVersion: rowVersion ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "fees.structure.repriced",
      entityType: "fee_structure",
      entityId: created.structureId,
      before: { superseded_structure_id: previous.id },
      after: { effective_from: input.effectiveFrom, items: input.items.length },
    });

    return { ...created, supersededStructureId: previous.id };
  });
}

/* -------------------------------------------------------------------------- *
 * applyDiscount / applyScholarship / endDiscount (08 §1.3, fees:approve)
 * -------------------------------------------------------------------------- */

export interface DiscountView {
  discountId: string;
}

interface DiscountRow {
  studentId: string;
  kind: "percent" | "fixed";
  percentBp: number | null;
  amountPaisa: bigint | null;
  appliesTo: ApplyDiscountInput["appliesTo"];
  reason: DiscountReason;
  reasonNote: string | null;
  effectiveFrom: CivilDate;
  effectiveTo: CivilDate | null;
}

async function insertDiscount(
  ctx: TenantContext,
  row: DiscountRow,
  action: "fees.discount.granted" | "fees.scholarship.granted",
): Promise<DiscountView> {
  return withTenantTransaction(ctx, async (tx) => {
    const student = await tx.student.findFirst({
      where: { id: row.studentId },
      select: { id: true },
    });
    if (student === null) {
      throw notFoundError("STU_NOT_FOUND", "Student not found.");
    }

    const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
    const discountId = newId();
    await tx.studentDiscount.create({
      data: {
        id: discountId,
        studentId: row.studentId,
        kind: row.kind,
        percentBp: row.percentBp,
        amountPaisa: row.amountPaisa,
        appliesTo: row.appliesTo,
        reason: row.reason,
        reasonNote: row.reasonNote,
        approvedBy: ctx.userId,
        effectiveFrom: civilToDbDate(row.effectiveFrom),
        effectiveTo:
          row.effectiveTo === null ? null : civilToDbDate(row.effectiveTo),
        ...syncCreateStamp({
          rowVersion: rowVersion ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.StudentDiscountUncheckedCreateInput,
    });

    await writeAudit(tx, ctx, {
      action,
      entityType: "student_discount",
      entityId: discountId,
      after: {
        student_id: row.studentId,
        kind: row.kind,
        percent_bp: row.percentBp,
        amount_paisa: row.amountPaisa?.toString() ?? null,
        applies_to: row.appliesTo,
        reason: row.reason,
        effective_from: row.effectiveFrom,
        effective_to: row.effectiveTo,
      },
    });

    return { discountId };
  });
}

export async function applyDiscount(
  ctx: TenantContext,
  rawInput: ApplyDiscountInput,
): Promise<DiscountView> {
  requirePermission(ctx, "fees:approve");
  const input = applyDiscountSchema.parse(rawInput);
  return insertDiscount(
    ctx,
    {
      studentId: input.studentId,
      kind: input.kind,
      percentBp: input.kind === "percent" ? input.percentBp : null,
      amountPaisa: input.kind === "fixed" ? BigInt(input.amountPaisa) : null,
      appliesTo: input.appliesTo,
      reason: input.reason,
      reasonNote: input.reasonNote ?? null,
      effectiveFrom: input.effectiveFrom as CivilDate,
      effectiveTo: input.effectiveTo as CivilDate | null,
    },
    "fees.discount.granted",
  );
}

/** Scholarship = a percent discount with `reason='scholarship'` (08 §1.3). */
export async function applyScholarship(
  ctx: TenantContext,
  rawInput: ApplyScholarshipInput,
): Promise<DiscountView> {
  requirePermission(ctx, "fees:approve");
  const input = applyScholarshipSchema.parse(rawInput);
  return insertDiscount(
    ctx,
    {
      studentId: input.studentId,
      kind: "percent",
      percentBp: input.percentBp,
      amountPaisa: null,
      appliesTo: input.appliesTo,
      reason: "scholarship",
      reasonNote: input.reasonNote ?? null,
      effectiveFrom: input.effectiveFrom as CivilDate,
      effectiveTo: input.effectiveTo as CivilDate | null,
    },
    "fees.scholarship.granted",
  );
}

export async function endDiscount(
  ctx: TenantContext,
  rawInput: EndDiscountInput,
): Promise<DiscountView> {
  requirePermission(ctx, "fees:approve");
  const input = endDiscountSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const discount = await tx.studentDiscount.findFirst({
      where: { id: input.discountId },
      select: { id: true, effectiveFrom: true, effectiveTo: true },
    });
    if (discount === null) {
      throw notFoundError("FEE_DISCOUNT_NOT_FOUND", "Discount not found.");
    }
    if (
      compareCivil(
        input.effectiveTo as CivilDate,
        dbDateToCivil(discount.effectiveFrom),
      ) < 0
    ) {
      throw new AppError(
        "VAL_INVALID_INPUT",
        "The end date cannot precede the discount's start date.",
        400,
      );
    }

    const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
    await tx.studentDiscount.update({
      where: { id: discount.id },
      data: {
        effectiveTo: civilToDbDate(input.effectiveTo as CivilDate),
        ...syncUpdateStamp({
          rowVersion: rowVersion ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "fees.discount.ended",
      entityType: "student_discount",
      entityId: discount.id,
      before: {
        effective_to:
          discount.effectiveTo === null
            ? null
            : dbDateToCivil(discount.effectiveTo),
      },
      after: { effective_to: input.effectiveTo },
    });

    return { discountId: discount.id };
  });
}
