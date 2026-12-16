import { z } from "zod";

import { asCivilDate, isValidCivilDate, type CivilDate } from "@/lib/dates";
import { paisaFromJSON, type Paisa } from "@/lib/money";
import {
  CivilDateStringSchema,
  mutationType,
  PaisaStringSchema,
  PROVISIONAL_NO_PATTERN,
  UuidSchema,
  UuidV7Schema,
} from "@/lib/sync-protocol";

/**
 * Expenses-module contract (08 §2, 02 §7, 03 §10.2) — shared by the client
 * enqueuer (`mutations.offline.ts`), the server rebase handler
 * (`handlers/expenses.create-voucher.ts`), the Server Actions and the UI.
 *
 * Wire shape rules (sync-decision §5): snake_case fields, money as integer
 * paisa strings (ADR-7), civil `'YYYY-MM-DD'` dates (ADR-8). Vouchers are
 * category F — append-only cash facts; the ONLY create path is the
 * `expenses.createVoucher` outbox mutation (even online). Voids/approvals
 * are online-only Server Actions over the in-row columns (02 §7.2).
 */

/* -------------------------------------------------------------------------- *
 * Mutation identity
 * -------------------------------------------------------------------------- */

export const EXPENSES_CREATE_VOUCHER = mutationType("expenses.createVoucher");
export const EXPENSES_CREATE_VOUCHER_OP_SCHEMA = 1;

/* -------------------------------------------------------------------------- *
 * Enums (mirror Prisma `payment_method` / `voucher_status` / frequencies)
 * -------------------------------------------------------------------------- */

export const PAYMENT_METHODS = [
  "cash",
  "bank_transfer",
  "jazzcash",
  "easypaisa",
  "cheque",
  "card",
  "other",
] as const;
export type PaymentMethodValue = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_METHOD_LABEL: Record<PaymentMethodValue, string> = {
  cash: "Cash",
  bank_transfer: "Bank transfer",
  jazzcash: "JazzCash",
  easypaisa: "Easypaisa",
  cheque: "Cheque",
  card: "Card",
  other: "Other",
};

export const VOUCHER_STATUSES = ["recorded", "approved", "voided"] as const;
export type VoucherStatusValue = (typeof VOUCHER_STATUSES)[number];

export const VOUCHER_STATUS_LABEL: Record<VoucherStatusValue, string> = {
  recorded: "Recorded",
  approved: "Approved",
  voided: "Voided",
};

export const RECURRENCE_FREQUENCIES = ["monthly", "quarterly", "yearly"] as const;
export type RecurrenceFrequencyValue = (typeof RECURRENCE_FREQUENCIES)[number];

export const RECURRENCE_FREQUENCY_LABEL: Record<RecurrenceFrequencyValue, string> =
  {
    monthly: "Monthly",
    quarterly: "Quarterly",
    yearly: "Yearly",
  };

export const PAYSLIP_STATUSES = ["draft", "approved", "paid"] as const;
export type PayslipStatusValue = (typeof PAYSLIP_STATUSES)[number];

export const PAYSLIP_STATUS_LABEL: Record<PayslipStatusValue, string> = {
  draft: "Draft",
  approved: "Approved",
  paid: "Paid",
};

/** The seeded system category payroll pays into (02 §17.2, 08 §2.2). */
export const TEACHER_SALARY_CATEGORY_NAME = "Teacher Salary";

/* -------------------------------------------------------------------------- *
 * Money helpers
 * -------------------------------------------------------------------------- */

/** Positive integer paisa as a wire string (`CHK amount_paisa > 0`). */
export const PositivePaisaStringSchema = PaisaStringSchema.refine(
  (value) => paisaFromJSON(value) > 0n,
  "Amount must be greater than zero",
);

/** Non-negative integer paisa as a wire string (allowances/deductions). */
export const NonNegativePaisaStringSchema = PaisaStringSchema.refine(
  (value) => paisaFromJSON(value) >= 0n,
  "Amount cannot be negative",
);

/** Payslip arithmetic (02 §4.8 CHK): `net = gross + allowances − deductions`. */
export function computeNetPaisa(
  grossPaisa: Paisa,
  allowancesPaisa: Paisa,
  deductionsPaisa: Paisa,
): Paisa {
  return grossPaisa + allowancesPaisa - deductionsPaisa;
}

/* -------------------------------------------------------------------------- *
 * Salary periods (`'YYYY-MM'` keys ↔ first-of-month civil dates)
 * -------------------------------------------------------------------------- */

export const PERIOD_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** `'YYYY-MM'` month key — payroll periods, job `period_key`s. */
export const PeriodKeySchema = z
  .string()
  .regex(PERIOD_KEY_PATTERN, "Expected a 'YYYY-MM' period");
export type PeriodKey = z.infer<typeof PeriodKeySchema>;

/** `'2026-07'` → `'2026-07-01'` (the DATE the period column stores). */
export function periodStartCivil(period: PeriodKey): CivilDate {
  return asCivilDate(`${period}-01`);
}

/** `'2026-07-01'` (or any day in the month) → `'2026-07'`. */
export function civilToPeriodKey(civil: CivilDate): PeriodKey {
  return civil.slice(0, 7);
}

/** Human period label: `'2026-07'` → `'July 2026'`. */
export function formatPeriod(period: PeriodKey): string {
  const [year, month] = period.split("-") as [string, string];
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, 1));
  return new Intl.DateTimeFormat("en-PK", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

/**
 * Next due period for a recurring template (08 §2.2): first generation is
 * due immediately; afterwards the frequency steps from the watermark.
 */
export function nextDuePeriod(
  lastGeneratedPeriod: PeriodKey | null,
  frequency: RecurrenceFrequencyValue,
): PeriodKey | null {
  if (lastGeneratedPeriod === null) return null; // due in whatever month is current
  const [yearStr, monthStr] = lastGeneratedPeriod.split("-") as [string, string];
  const step =
    frequency === "monthly" ? 1 : frequency === "quarterly" ? 3 : 12;
  const zeroBased = Number(yearStr) * 12 + (Number(monthStr) - 1) + step;
  const year = Math.floor(zeroBased / 12);
  const month = (zeroBased % 12) + 1;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

/**
 * Is the template due in `currentPeriod` on `localDay`? (Generator gate:
 * `last_generated_period < current period AND day_of_month reached`.)
 */
export function isTemplateDue(
  template: {
    lastGeneratedPeriod: PeriodKey | null;
    frequency: RecurrenceFrequencyValue;
    dayOfMonth: number;
  },
  currentPeriod: PeriodKey,
  localDay: number,
): boolean {
  if (localDay < template.dayOfMonth) return false;
  const due = nextDuePeriod(template.lastGeneratedPeriod, template.frequency);
  if (due === null) return true;
  return due <= currentPeriod;
}

/* -------------------------------------------------------------------------- *
 * expenses.createVoucher — wire args (opSchema 1)
 * -------------------------------------------------------------------------- */

export const CreateVoucherArgsSchema = z
  .object({
    /** Client-minted UUIDv7 primary key (ADR-3) — the idempotency guard. */
    voucher_id: UuidV7Schema,
    category_id: UuidSchema,
    amount_paisa: PositivePaisaStringSchema,
    expense_date: CivilDateStringSchema,
    method: z.enum(PAYMENT_METHODS),
    method_ref: z.string().trim().min(1).max(120).optional(),
    payee_name: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().min(1).max(1000).optional(),
    /** `PRV-{deviceCode}-{seq}` — persisted alongside the official number. */
    provisional_voucher_no: z
      .string()
      .regex(PROVISIONAL_NO_PATTERN)
      .optional(),
  })
  .strict();
export type CreateVoucherArgs = z.infer<typeof CreateVoucherArgsSchema>;

/** Parking keys / sync-chip ids for the mutation (05 §5.2). */
export function voucherEntityIds(args: CreateVoucherArgs): string[] {
  return [args.voucher_id];
}

/* -------------------------------------------------------------------------- *
 * Record-voucher form (client) → wire args
 * -------------------------------------------------------------------------- */

export const voucherFormSchema = z.object({
  categoryId: z.string().min(1, "Pick a category"),
  amountPaisa: PositivePaisaStringSchema.or(
    z.literal("").refine(() => false, "Enter an amount"),
  ),
  // Boolean-typed predicate: the `isValidCivilDate` type GUARD would brand
  // the schema output and break react-hook-form's resolver typing.
  expenseDate: z
    .string()
    .refine((value: string): boolean => isValidCivilDate(value), "Pick a valid date"),
  method: z.enum(PAYMENT_METHODS),
  methodRef: z.string().trim().max(120),
  payeeName: z.string().trim().max(160),
  description: z.string().trim().max(1000),
});
export type VoucherFormValues = z.infer<typeof voucherFormSchema>;

export function buildCreateVoucherArgs(
  voucherId: string,
  values: VoucherFormValues,
  provisionalNo?: string,
): CreateVoucherArgs {
  return CreateVoucherArgsSchema.parse({
    voucher_id: voucherId,
    category_id: values.categoryId,
    amount_paisa: values.amountPaisa,
    expense_date: values.expenseDate,
    method: values.method,
    ...(values.methodRef === "" ? {} : { method_ref: values.methodRef }),
    ...(values.payeeName === "" ? {} : { payee_name: values.payeeName }),
    ...(values.description === "" ? {} : { description: values.description }),
    ...(provisionalNo === undefined
      ? {}
      : { provisional_voucher_no: provisionalNo }),
  });
}

/* -------------------------------------------------------------------------- *
 * Server Action inputs (online-only intents)
 * -------------------------------------------------------------------------- */

export const approveVoucherSchema = z.object({ voucherId: UuidSchema });
export type ApproveVoucherInput = z.infer<typeof approveVoucherSchema>;

export const voidVoucherSchema = z.object({
  voucherId: UuidSchema,
  reason: z.string().trim().min(3, "Give a short reason").max(500),
});
export type VoidVoucherInput = z.infer<typeof voidVoucherSchema>;

export const categoryFormSchema = z.object({
  name: z.string().trim().min(2, "Name the category").max(80),
});
export type CategoryFormValues = z.infer<typeof categoryFormSchema>;

export const renameCategorySchema = categoryFormSchema.extend({
  categoryId: UuidSchema,
});
export type RenameCategoryInput = z.infer<typeof renameCategorySchema>;

export const deleteCategorySchema = z.object({ categoryId: UuidSchema });
export type DeleteCategoryInput = z.infer<typeof deleteCategorySchema>;

export const recurringTemplateFormSchema = z.object({
  label: z.string().trim().min(2, "Label the expense").max(120),
  categoryId: z.string().min(1, "Pick a category"),
  amountPaisa: PositivePaisaStringSchema.or(
    z.literal("").refine(() => false, "Enter an amount"),
  ),
  frequency: z.enum(RECURRENCE_FREQUENCIES),
  /** CHK 1..28 — keeps every frequency valid in February (02 §7.3). */
  dayOfMonth: z.int().min(1).max(28),
  isActive: z.boolean(),
});
export type RecurringTemplateFormValues = z.infer<
  typeof recurringTemplateFormSchema
>;

export const upsertRecurringSchema = recurringTemplateFormSchema.extend({
  /** Present = update; absent = create. */
  templateId: UuidSchema.optional(),
});
export type UpsertRecurringInput = z.infer<typeof upsertRecurringSchema>;

export const deleteRecurringSchema = z.object({ templateId: UuidSchema });
export type DeleteRecurringInput = z.infer<typeof deleteRecurringSchema>;

/* -------------------------------------------------------------------------- *
 * Payroll inputs (08 §2.2 — SA-driven, deliberately not a cron)
 * -------------------------------------------------------------------------- */

export const processSalarySchema = z.object({ period: PeriodKeySchema });
export type ProcessSalaryInput = z.infer<typeof processSalarySchema>;

export const updatePayslipSchema = z.object({
  payslipId: UuidSchema,
  allowancesPaisa: NonNegativePaisaStringSchema,
  deductionsPaisa: NonNegativePaisaStringSchema,
});
export type UpdatePayslipInput = z.infer<typeof updatePayslipSchema>;

export const approvePayslipsSchema = z.object({
  payslipIds: z.array(UuidSchema).min(1).max(500),
});
export type ApprovePayslipsInput = z.infer<typeof approvePayslipsSchema>;

export const payPayslipSchema = z.object({
  payslipId: UuidSchema,
  method: z.enum(PAYMENT_METHODS).default("cash"),
  methodRef: z.string().trim().max(120).default(""),
});
export type PayPayslipInput = z.infer<typeof payPayslipSchema>;
