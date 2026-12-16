import type { MirrorRow } from "@/offline/db";

import type {
  PaymentMethodValue,
  PayslipStatusValue,
  PeriodKey,
  RecurrenceFrequencyValue,
  VoucherStatusValue,
} from "./schemas";

/**
 * Mirror-row shapes the expenses screens read from Dexie (snake_case
 * Postgres row images, sync-decision §3.1). Money is integer paisa as
 * decimal strings on the mirror (ADR-7 transport form).
 */

export interface VoucherRow extends MirrorRow {
  category_id: string;
  voucher_no: string | null;
  provisional_voucher_no: string | null;
  amount_paisa: string;
  /** Civil `'YYYY-MM-DD'`. */
  expense_date: string;
  payee_name: string | null;
  method: PaymentMethodValue;
  method_ref: string | null;
  description: string | null;
  recurring_template_id: string | null;
  status: VoucherStatusValue;
  voided_at?: string | null;
  void_reason?: string | null;
  approved_at?: string | null;
}

export interface CategoryRow extends MirrorRow {
  name: string;
  is_system: boolean;
}

export interface PayslipRow extends MirrorRow {
  teacher_id: string;
  /** `'YYYY-MM-DD'` first-of-month (DATE column image). */
  period: string;
  gross_paisa: string;
  allowances_paisa: string;
  deductions_paisa: string;
  net_paisa: string;
  status: PayslipStatusValue;
  paid_at: string | null;
  expense_voucher_id: string | null;
}

/** Voucher list row with the joined category name (display + search). */
export interface VoucherListRow extends VoucherRow {
  category_name: string;
  /** Official number, else provisional alias, else em dash. */
  display_no: string;
}

/** Payslip row joined to the teacher mirror row. */
export interface PayslipListRow extends PayslipRow {
  teacher_name: string;
  employee_no: string | null;
}

/**
 * Recurring-template row as the list Server Action returns it (category O —
 * online-only; the client owns this structural mirror of the service type
 * so no server module is imported across the client boundary).
 */
export interface RecurringTemplateClientRow {
  id: string;
  label: string;
  categoryId: string;
  categoryName: string;
  amountPaisa: string;
  frequency: RecurrenceFrequencyValue;
  dayOfMonth: number;
  isActive: boolean;
  lastGeneratedPeriod: PeriodKey | null;
}
