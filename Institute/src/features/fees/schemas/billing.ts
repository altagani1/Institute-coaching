import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";

/**
 * Billing-engine schemas (08 §1.2–§1.5, §1.9–§1.10; 03 §10.2) — ONE schema,
 * TWO parses (ADR-9): react-hook-form resolvers parse on the client, the
 * Server Action re-parses before the service runs. Client-safe: no server
 * imports. Money is integer paisa carried as decimal strings on the wire
 * (ADR-7); services convert with `BigInt(...)` at the Prisma edge.
 *
 * Everything in this file is ONLINE-ONLY surface (sync spec §10): fee
 * structures, discounts/scholarships, ad-hoc invoices, cancellation, fine
 * waivers and period reopening never ride the outbox. The offline-capable
 * fees surfaces (`fees.recordPayment`) live in the payments schema module.
 */

/* -------------------------------------------------------------------------- *
 * Shared field schemas
 * -------------------------------------------------------------------------- */

/** MoneyInput transport: integer paisa as a decimal string (ADR-7 wire form). */
export const paisaStringSchema = z
  .string()
  .regex(/^\d{1,15}$/, "Enter an amount");

/** Strictly positive paisa string (charge lines, fixed discounts, waivers). */
export const positivePaisaStringSchema = paisaStringSchema.refine(
  (value) => BigInt(value) > 0n,
  "Amount must be greater than zero",
);

// Explicitly boolean-typed predicate: the `isValidCivilDate` type guard would
// otherwise brand the schema output and fight react-hook-form (teachers
// module precedent).
export const civilDateSchema = z
  .string()
  .refine((value: string): boolean => isValidCivilDate(value), "Pick a valid date");

/** First-of-month civil date — the canonical `period` key (02 §6.11). */
export const periodDateSchema = civilDateSchema.refine(
  (value: string): boolean => value.endsWith("-01"),
  "A billing period is the first day of its month",
);

/* -------------------------------------------------------------------------- *
 * Domain enums (mirror prisma/schema/fees.prisma — 02 §6)
 * -------------------------------------------------------------------------- */

export const FEE_ITEM_TYPES = [
  "monthly",
  "admission",
  "registration",
  "exam",
  "other",
] as const;
export type FeeItemType = (typeof FEE_ITEM_TYPES)[number];

export const FEE_RECURRENCES = ["monthly", "one_time", "annual"] as const;
export type FeeRecurrence = (typeof FEE_RECURRENCES)[number];

export const DISCOUNT_REASONS = [
  "scholarship",
  "sibling",
  "staff_child",
  "financial_aid",
  "other",
] as const;
export type DiscountReason = (typeof DISCOUNT_REASONS)[number];

export const PRORATION_MODES = ["none", "half", "daily"] as const;
export type ProrationMode = (typeof PRORATION_MODES)[number];

export const FEE_ITEM_TYPE_LABEL: Record<FeeItemType, string> = {
  monthly: "Monthly",
  admission: "Admission",
  registration: "Registration",
  exam: "Exam",
  other: "Other",
};

export const DISCOUNT_REASON_LABEL: Record<DiscountReason, string> = {
  scholarship: "Scholarship",
  sibling: "Sibling discount",
  staff_child: "Staff child",
  financial_aid: "Financial aid",
  other: "Other",
};

/* -------------------------------------------------------------------------- *
 * Fee structures (08 §1.2 — R category, online-only, effective-dated)
 * -------------------------------------------------------------------------- */

export const feeStructureItemInputSchema = z.object({
  itemType: z.enum(FEE_ITEM_TYPES),
  label: z.string().trim().min(1, "Label is required").max(200),
  /** `>= 0`: a zero-amount line is legal (e.g. waived registration). */
  amountPaisa: paisaStringSchema,
  recurrence: z.enum(FEE_RECURRENCES),
});
export type FeeStructureItemInput = z.infer<typeof feeStructureItemInputSchema>;

export const createFeeStructureSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  /** NULL = institute-wide default (08 §1.3 rung d). */
  classId: z.uuid().nullable(),
  batchId: z.uuid().nullable(),
  effectiveFrom: civilDateSchema,
  items: z
    .array(feeStructureItemInputSchema)
    .min(1, "Add at least one fee item")
    .max(50),
});
export type CreateFeeStructureInput = z.infer<typeof createFeeStructureSchema>;

/**
 * Repricing = a NEW effective-dated row superseding the old one (08 §1.2:
 * "new pricing = new row, never UPDATE amounts"). The scope (class/batch) is
 * inherited from the superseded structure.
 */
export const updateFeeStructureSchema = z.object({
  structureId: z.uuid(),
  name: z.string().trim().min(1).max(200).optional(),
  effectiveFrom: civilDateSchema,
  items: z
    .array(feeStructureItemInputSchema)
    .min(1, "Add at least one fee item")
    .max(50),
});
export type UpdateFeeStructureInput = z.infer<typeof updateFeeStructureSchema>;

/* -------------------------------------------------------------------------- *
 * Discounts & scholarships (08 §1.3–§1.4 — fees:approve, online-only)
 * -------------------------------------------------------------------------- */

const discountBase = z.object({
  studentId: z.uuid(),
  /** NULL = applies to all item types (02 §6.2). */
  appliesTo: z.enum(FEE_ITEM_TYPES).nullable(),
  reasonNote: z.string().trim().max(500).optional(),
  effectiveFrom: civilDateSchema,
  effectiveTo: civilDateSchema.nullable(),
});

export const applyDiscountSchema = z
  .discriminatedUnion("kind", [
    discountBase.extend({
      kind: z.literal("percent"),
      /** Basis points: 100 = 1%, 10000 = full waiver. */
      percentBp: z
        .number()
        .int()
        .min(1, "Percentage must be positive")
        .max(10_000, "Percentage cannot exceed 100%"),
      reason: z.enum(DISCOUNT_REASONS),
    }),
    discountBase.extend({
      kind: z.literal("fixed"),
      amountPaisa: positivePaisaStringSchema,
      reason: z.enum(DISCOUNT_REASONS),
    }),
  ])
  .refine(
    (value) =>
      value.effectiveTo === null || value.effectiveTo >= value.effectiveFrom,
    { message: "End date must be on or after the start date", path: ["effectiveTo"] },
  );
export type ApplyDiscountInput = z.infer<typeof applyDiscountSchema>;

/**
 * Scholarship = the same machinery with `reason` pinned (08 §1.3: "same
 * machinery, separate reporting bucket"); defaults to a full waiver.
 */
export const applyScholarshipSchema = z
  .object({
    studentId: z.uuid(),
    percentBp: z.number().int().min(1).max(10_000).default(10_000),
    appliesTo: z.enum(FEE_ITEM_TYPES).nullable(),
    reasonNote: z.string().trim().max(500).optional(),
    effectiveFrom: civilDateSchema,
    effectiveTo: civilDateSchema.nullable(),
  })
  .refine(
    (value) =>
      value.effectiveTo === null || value.effectiveTo >= value.effectiveFrom,
    { message: "End date must be on or after the start date", path: ["effectiveTo"] },
  );
export type ApplyScholarshipInput = z.infer<typeof applyScholarshipSchema>;

export const endDiscountSchema = z.object({
  discountId: z.uuid(),
  effectiveTo: civilDateSchema,
});
export type EndDiscountInput = z.infer<typeof endDiscountSchema>;

/* -------------------------------------------------------------------------- *
 * Manual invoice ops (08 §1.5 — ad-hoc invoices, cancellation, fine waiver)
 * -------------------------------------------------------------------------- */

export const adHocInvoiceLineSchema = z.object({
  label: z.string().trim().min(1, "Label is required").max(200),
  amountPaisa: positivePaisaStringSchema,
  itemType: z.enum(FEE_ITEM_TYPES).default("other"),
});
export type AdHocInvoiceLineInput = z.infer<typeof adHocInvoiceLineSchema>;

export const createAdHocInvoiceSchema = z.object({
  studentId: z.uuid(),
  dueDate: civilDateSchema,
  lines: z.array(adHocInvoiceLineSchema).min(1, "Add at least one line").max(20),
});
export type CreateAdHocInvoiceInput = z.infer<typeof createAdHocInvoiceSchema>;

export const cancelInvoiceSchema = z.object({
  invoiceId: z.uuid(),
  reason: z.string().trim().min(1, "A cancellation reason is required").max(500),
});
export type CancelInvoiceInput = z.infer<typeof cancelInvoiceSchema>;

export const waiveFineSchema = z.object({
  invoiceId: z.uuid(),
  amountPaisa: positivePaisaStringSchema,
  reason: z.string().trim().min(1, "A waiver reason is required").max(500),
});
export type WaiveFineInput = z.infer<typeof waiveFineSchema>;

/* -------------------------------------------------------------------------- *
 * Finance periods (08 §2.2 — reopen latest-only, admin)
 * -------------------------------------------------------------------------- */

export const reopenPeriodSchema = z.object({
  /** First-of-month civil date of the period to reopen. */
  period: periodDateSchema,
});
export type ReopenPeriodInput = z.infer<typeof reopenPeriodSchema>;
