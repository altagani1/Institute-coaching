"use client";

import { paisaFromJSON, type Paisa } from "@/lib/money";
import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import { civilToPeriodKey, type PeriodKey } from "./schemas";
import type {
  CategoryRow,
  PayslipListRow,
  PayslipRow,
  VoucherListRow,
  VoucherRow,
} from "./types";

/**
 * Expenses-module Dexie read hooks (06 §6.1): vouchers + categories come
 * from the receptionist/admin mirror buckets; payslips exist only in the
 * ADMIN mirror (receptionists carry no salary rows — sync spec §5), so the
 * salaries hooks simply resolve empty for other roles. Every hook returns
 * `undefined` while loading and filters tombstones.
 */

function live<T extends { deleted_at?: string | null }>(rows: T[]): T[] {
  return rows.filter((row) => row.deleted_at == null);
}

/** The mounted offline scope, or `null` (SSR / non-sync session). */
export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

export function useExpenseCategories(
  db: OfflineDb | null,
): CategoryRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.expense_categories.toArray()) as CategoryRow[]);
    return rows.sort((a, b) =>
      a.is_system === b.is_system
        ? a.name.localeCompare(b.name)
        : a.is_system
          ? -1
          : 1,
    );
  }, [db?.name]);
}

/** The period's vouchers, newest first, category joined. */
export function useVouchers(
  db: OfflineDb | null,
  period: PeriodKey,
): VoucherListRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [voucherRows, categoryRows] = await Promise.all([
      db.expense_vouchers.toArray(),
      db.expense_categories.toArray(),
    ]);
    const vouchers = voucherRows as VoucherRow[];
    const categories = categoryRows as CategoryRow[];
    const categoryById = new Map(categories.map((row) => [row.id, row.name]));
    return vouchers
      .filter((row) => civilToPeriodKey(asCivil(row.expense_date)) === period)
      .map((row) => ({
        ...row,
        category_name: categoryById.get(row.category_id) ?? "—",
        display_no: row.voucher_no ?? row.provisional_voucher_no ?? "—",
      }))
      .sort((a, b) => (a.expense_date < b.expense_date ? 1 : -1));
  }, [db?.name, period]);
}

// `expense_date` in the mirror is already a civil string; brand locally.
function asCivil(value: string): Parameters<typeof civilToPeriodKey>[0] {
  return value.slice(0, 10) as Parameters<typeof civilToPeriodKey>[0];
}

export interface MonthlyExpenseSummary {
  /** Confirmed outflow (recorded + approved) of the period. */
  totalPaisa: Paisa;
  voucherCount: number;
  /** Vouchers still awaiting the admin approval review. */
  awaitingReviewCount: number;
  /** Locally-captured vouchers not yet acked by the server. */
  unsyncedCount: number;
  /** Net salaries paid in the period (admin mirror only; 0 elsewhere). */
  salariesPaidPaisa: Paisa;
}

/** Live month cards over the mirror (works offline; 08 §2 quick totals). */
export function useMonthlyExpenseSummary(
  db: OfflineDb | null,
  period: PeriodKey,
): MonthlyExpenseSummary | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const vouchers = (await db.expense_vouchers.toArray()) as VoucherRow[];
    const inPeriod = vouchers.filter(
      (row) => civilToPeriodKey(asCivil(row.expense_date)) === period,
    );
    let totalPaisa = 0n;
    let awaitingReviewCount = 0;
    let unsyncedCount = 0;
    for (const voucher of inPeriod) {
      if (voucher.status !== "voided") totalPaisa += paisaFromJSON(voucher.amount_paisa);
      if (voucher.status === "recorded") awaitingReviewCount += 1;
      if (voucher._pending === true) unsyncedCount += 1;
    }
    const payslips = (await db.salary_payslips.toArray()) as PayslipRow[];
    let salariesPaidPaisa = 0n;
    for (const payslip of payslips) {
      if (
        payslip.status === "paid" &&
        civilToPeriodKey(asCivil(payslip.period)) === period
      ) {
        salariesPaidPaisa += paisaFromJSON(payslip.net_paisa);
      }
    }
    return {
      totalPaisa,
      voucherCount: inPeriod.length,
      awaitingReviewCount,
      unsyncedCount,
      salariesPaidPaisa,
    };
  }, [db?.name, period]);
}

/** The period's payslips joined to teacher names (admin mirror). */
export function usePayslips(
  db: OfflineDb | null,
  period: PeriodKey,
): PayslipListRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [payslipRows, teachers] = await Promise.all([
      db.salary_payslips.toArray(),
      db.teachers.toArray(),
    ]);
    const payslips = payslipRows as PayslipRow[];
    const teacherById = new Map(teachers.map((row) => [row.id, row]));
    return payslips
      .filter((row) => civilToPeriodKey(asCivil(row.period)) === period)
      .map((row) => {
        const teacher = teacherById.get(row.teacher_id);
        return {
          ...row,
          teacher_name:
            typeof teacher?.["full_name"] === "string"
              ? teacher["full_name"]
              : "—",
          employee_no:
            typeof teacher?.["employee_no"] === "string"
              ? teacher["employee_no"]
              : null,
        };
      })
      .sort((a, b) => a.teacher_name.localeCompare(b.teacher_name));
  }, [db?.name, period]);
}
