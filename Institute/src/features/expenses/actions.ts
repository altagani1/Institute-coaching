"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  createExpenseCategory,
  deleteExpenseCategory,
  renameExpenseCategory,
  type CategoryResult,
} from "@/server/services/expenses/categories.service";
import {
  approvePayslips,
  payPayslip,
  processTeacherSalary,
  updatePayslip,
  type ApprovedPayslips,
  type PaidPayslip,
  type ProcessedSalaryPeriod,
  type UpdatedPayslip,
} from "@/server/services/expenses/payroll.service";
import {
  deleteRecurringExpense,
  listRecurringExpenses,
  upsertRecurringExpense,
  type RecurringTemplateRow,
  type RecurringTemplateResult,
} from "@/server/services/expenses/recurring.service";
import {
  approveVoucher,
  voidVoucher,
  type ApprovedVoucher,
  type VoidedVoucher,
} from "@/server/services/expenses/vouchers.service";

import type {
  ApprovePayslipsInput,
  ApproveVoucherInput,
  CategoryFormValues,
  DeleteCategoryInput,
  DeleteRecurringInput,
  PayPayslipInput,
  ProcessSalaryInput,
  RenameCategoryInput,
  UpdatePayslipInput,
  UpsertRecurringInput,
  VoidVoucherInput,
} from "./schemas";

/**
 * Expenses-module Server Actions — the ONLINE-ONLY intents of 03 §10.2 / 08
 * §2: voucher review (approve/void over the in-row columns), category CRUD
 * (category R reference rows), recurring templates (category O) and the
 * whole payroll state machine. Voucher CREATION has no action here — single
 * write path, it is the `expenses.createVoucher` outbox mutation
 * (`mutations.offline.ts`), even online.
 *
 * Writes that land in synced tables (vouchers, categories, payslips) are
 * followed by `syncNow()` on the calling screen so the Dexie mirror
 * converges immediately; `updateTag` covers online-only readers (reports,
 * dashboards).
 */

type Runner = <T>(
  fn: (ctx: Awaited<ReturnType<typeof buildTenantContext>>) => Promise<T>,
  invalidate?: (instituteId: string) => void,
) => Promise<ActionResult<T>>;

const run: Runner = async (fn, invalidate) => {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const data = await fn(ctx);
    invalidate?.(ctx.instituteId);
    return ok(data);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
};

const invalidateExpenses = (instituteId: string): void => {
  updateTag(cacheTagFor("expenses", instituteId));
};

/* ─── Vouchers (review gates) ─────────────────────────────────────────────── */

export async function approveVoucherAction(
  input: ApproveVoucherInput,
): Promise<ActionResult<ApprovedVoucher>> {
  return run((ctx) => approveVoucher(ctx, input), invalidateExpenses);
}

export async function voidVoucherAction(
  input: VoidVoucherInput,
): Promise<ActionResult<VoidedVoucher>> {
  return run((ctx) => voidVoucher(ctx, input), invalidateExpenses);
}

/* ─── Categories ──────────────────────────────────────────────────────────── */

export async function createExpenseCategoryAction(
  input: CategoryFormValues,
): Promise<ActionResult<CategoryResult>> {
  return run((ctx) => createExpenseCategory(ctx, input), invalidateExpenses);
}

export async function renameExpenseCategoryAction(
  input: RenameCategoryInput,
): Promise<ActionResult<CategoryResult>> {
  return run((ctx) => renameExpenseCategory(ctx, input), invalidateExpenses);
}

export async function deleteExpenseCategoryAction(
  input: DeleteCategoryInput,
): Promise<ActionResult<{ categoryId: string }>> {
  return run((ctx) => deleteExpenseCategory(ctx, input), invalidateExpenses);
}

/* ─── Recurring templates (category O — online list + CRUD) ──────────────── */

export async function listRecurringExpensesAction(): Promise<
  ActionResult<RecurringTemplateRow[]>
> {
  return run((ctx) => listRecurringExpenses(ctx));
}

export async function upsertRecurringExpenseAction(
  input: UpsertRecurringInput,
): Promise<ActionResult<RecurringTemplateResult>> {
  return run((ctx) => upsertRecurringExpense(ctx, input), invalidateExpenses);
}

export async function deleteRecurringExpenseAction(
  input: DeleteRecurringInput,
): Promise<ActionResult<{ templateId: string }>> {
  return run((ctx) => deleteRecurringExpense(ctx, input), invalidateExpenses);
}

/* ─── Payroll (08 §2.2 state machine) ─────────────────────────────────────── */

export async function processTeacherSalaryAction(
  input: ProcessSalaryInput,
): Promise<ActionResult<ProcessedSalaryPeriod>> {
  return run((ctx) => processTeacherSalary(ctx, input), invalidateExpenses);
}

export async function updatePayslipAction(
  input: UpdatePayslipInput,
): Promise<ActionResult<UpdatedPayslip>> {
  return run((ctx) => updatePayslip(ctx, input), invalidateExpenses);
}

export async function approvePayslipsAction(
  input: ApprovePayslipsInput,
): Promise<ActionResult<ApprovedPayslips>> {
  return run((ctx) => approvePayslips(ctx, input), invalidateExpenses);
}

export async function payPayslipAction(
  input: PayPayslipInput,
): Promise<ActionResult<PaidPayslip>> {
  return run((ctx) => payPayslip(ctx, input), invalidateExpenses);
}
