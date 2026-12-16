import { toCivilDate, type CivilDate } from "@/lib/dates";
import type { Paisa } from "@/lib/money";
import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import type { ReportCell, TabularReport } from "@/server/exports/tabular";
import {
  assertRange,
  civilLabel,
  civilToDbDate,
  dbDateToCivil,
  monthKeysBetween,
  monthLabel,
  monthStartCivil,
  monthWindow,
  previousMonthKey,
  widenedInstantRange,
  withReportRead,
  type MonthKey,
} from "@/server/services/reports/shared";

/**
 * Finance report resolvers (08 §7.2 `expense-by-category` /
 * `expense-register` / `revenue-trend` / `profit-loss`). Strategy S: closed
 * months read `monthly_finance_summaries` snapshots verbatim (immutable
 * once closed, 08 §2.2); open months compute live and are flagged
 * "provisional". P&L is CASH BASIS — collections are revenue, not billed
 * dues (08 Open Q7; both figures shown).
 */

/* -------------------------------------------------------------------------- *
 * Shared monthly finance loader (exports + /reports/profit-loss screen)
 * -------------------------------------------------------------------------- */

export interface MonthFinance {
  month: MonthKey;
  billedPaisa: Paisa;
  collectedPaisa: Paisa;
  outstandingPaisa: Paisa;
  expensePaisa: Paisa;
  netPaisa: Paisa;
  /** Category NAME → paisa (snapshot ids are resolved to names here). */
  expenseByCategory: Record<string, Paisa>;
  /** True when computed live (no close snapshot yet). */
  provisional: boolean;
}

async function categoryNames(
  tx: TenantTransaction,
): Promise<Map<string, string>> {
  const categories = await tx.expenseCategory.findMany({
    where: { deletedAt: {} }, // include soft-deleted: old vouchers reference them
    select: { id: true, name: true },
  });
  return new Map(categories.map((category) => [category.id, category.name]));
}

async function liveMonthFinance(
  tx: TenantTransaction,
  month: MonthKey,
  timezone: string,
  names: Map<string, string>,
): Promise<MonthFinance> {
  const window = monthWindow(month);
  const periodStart = civilToDbDate(monthStartCivil(month));

  const [billedMonthly, billedAdHoc, payments, openInvoices, vouchers] =
    await Promise.all([
      tx.feeInvoice.aggregate({
        where: { period: periodStart, status: { not: "cancelled" } },
        _sum: { netPaisa: true },
      }),
      tx.feeInvoice.aggregate({
        where: {
          period: null,
          status: { not: "cancelled" },
          createdAt: widenedInstantRange(window.start, window.end),
        },
        _sum: { netPaisa: true },
      }),
      tx.feePayment.findMany({
        where: {
          status: "confirmed",
          recordedAt: widenedInstantRange(window.start, window.end),
        },
        select: { amountPaisa: true, recordedAt: true },
      }),
      tx.feeInvoice.findMany({
        where: { status: { in: ["issued", "partially_paid"] } },
        select: { netPaisa: true, paidPaisa: true },
      }),
      tx.expenseVoucher.findMany({
        where: {
          status: { not: "voided" },
          expenseDate: {
            gte: civilToDbDate(window.start),
            lte: civilToDbDate(window.end),
          },
        },
        select: { categoryId: true, amountPaisa: true },
      }),
    ]);

  // Mirror the monthly close's clock: `recorded_at` is the financial
  // ordering clock (08 §2.2), bounded to the institute-local civil month.
  let collected = 0n;
  for (const payment of payments) {
    const day = toCivilDate(payment.recordedAt, timezone);
    if (day >= window.start && day <= window.end) {
      collected += payment.amountPaisa;
    }
  }

  const outstanding = openInvoices.reduce((sum, invoice) => {
    const balance = invoice.netPaisa - invoice.paidPaisa;
    return balance > 0n ? sum + balance : sum;
  }, 0n);

  let expenseTotal = 0n;
  const byCategory: Record<string, Paisa> = {};
  for (const voucher of vouchers) {
    expenseTotal += voucher.amountPaisa;
    const name = names.get(voucher.categoryId) ?? "Other";
    byCategory[name] = (byCategory[name] ?? 0n) + voucher.amountPaisa;
  }

  const billed =
    (billedMonthly._sum.netPaisa ?? 0n) + (billedAdHoc._sum.netPaisa ?? 0n);

  return {
    month,
    billedPaisa: billed,
    collectedPaisa: collected,
    outstandingPaisa: outstanding,
    expensePaisa: expenseTotal,
    netPaisa: collected - expenseTotal,
    expenseByCategory: byCategory,
    provisional: true,
  };
}

/** Snapshot-first monthly finance for a set of months (ascending). */
export async function loadMonthlyFinance(
  ctx: TenantContext,
  months: readonly MonthKey[],
): Promise<MonthFinance[]> {
  return withReportRead(ctx, async (tx) => {
    const settings = await tx.instituteSettings.findFirst({
      select: { timezone: true },
    });
    const timezone = settings?.timezone ?? "Asia/Karachi";
    const names = await categoryNames(tx);

    const snapshots = await tx.monthlyFinanceSummary.findMany({
      where: {
        period: { in: months.map((m) => civilToDbDate(monthStartCivil(m))) },
      },
      select: {
        period: true,
        feesBilledPaisa: true,
        feesCollectedPaisa: true,
        feesOutstandingPaisa: true,
        expenseTotalPaisa: true,
        expenseByCategory: true,
        netPaisa: true,
      },
    });
    const byMonth = new Map(
      snapshots.map((snapshot) => [
        dbDateToCivil(snapshot.period).slice(0, 7),
        snapshot,
      ]),
    );

    const result: MonthFinance[] = [];
    for (const month of months) {
      const snapshot = byMonth.get(month);
      if (snapshot === undefined) {
        result.push(await liveMonthFinance(tx, month, timezone, names));
        continue;
      }
      const byCategory: Record<string, Paisa> = {};
      const raw = snapshot.expenseByCategory as Record<string, string>;
      for (const [categoryId, amount] of Object.entries(raw)) {
        const name = names.get(categoryId) ?? "Other";
        byCategory[name] = (byCategory[name] ?? 0n) + BigInt(amount);
      }
      result.push({
        month,
        billedPaisa: snapshot.feesBilledPaisa,
        collectedPaisa: snapshot.feesCollectedPaisa,
        outstandingPaisa: snapshot.feesOutstandingPaisa,
        expensePaisa: snapshot.expenseTotalPaisa,
        netPaisa: snapshot.netPaisa,
        expenseByCategory: byCategory,
        provisional: false,
      });
    }
    return result;
  });
}

/* -------------------------------------------------------------------------- *
 * expense-by-category (S/L)
 * -------------------------------------------------------------------------- */

export interface ExpenseByCategoryParams {
  fromMonth: MonthKey;
  toMonth: MonthKey;
}

export async function resolveExpenseByCategory(
  ctx: TenantContext,
  params: ExpenseByCategoryParams,
): Promise<TabularReport> {
  const months = monthKeysBetween(params.fromMonth, params.toMonth);
  const finance = await loadMonthlyFinance(ctx, months);

  const totals = new Map<string, Paisa>();
  let grandTotal = 0n;
  for (const month of finance) {
    for (const [name, amount] of Object.entries(month.expenseByCategory)) {
      totals.set(name, (totals.get(name) ?? 0n) + amount);
      grandTotal += amount;
    }
  }

  const rows: ReportCell[][] = [...totals.entries()]
    .sort(([, a], [, b]) => (a === b ? 0 : a > b ? -1 : 1))
    .map(([name, amount]) => [
      name,
      amount,
      grandTotal > 0n ? Number((amount * 1000n) / grandTotal) / 10 : 0,
    ]);

  const provisional = finance.some((month) => month.provisional);
  return {
    key: "expense-by-category",
    title: "Expense report by category",
    subtitle:
      months.length === 1
        ? monthLabel(months[0] ?? "")
        : `${monthLabel(params.fromMonth)} – ${monthLabel(params.toMonth)}`,
    ...(provisional
      ? {
          footnote:
            "Includes open month(s) computed live — provisional until monthly close.",
        }
      : {}),
    sections: [
      {
        columns: [
          { header: "Category", width: 26 },
          { header: "Amount", kind: "money" },
          { header: "Share %", kind: "number" },
        ],
        rows,
        totals: ["Total", grandTotal, 100],
      },
    ],
  };
}

/* -------------------------------------------------------------------------- *
 * expense-register (L)
 * -------------------------------------------------------------------------- */

export interface ExpenseRegisterParams {
  from: CivilDate;
  to: CivilDate;
  categoryId?: string | undefined;
}

export async function resolveExpenseRegister(
  ctx: TenantContext,
  params: ExpenseRegisterParams,
): Promise<TabularReport> {
  assertRange(params.from, params.to);
  return withReportRead(ctx, async (tx) => {
    const vouchers = await tx.expenseVoucher.findMany({
      where: {
        expenseDate: {
          gte: civilToDbDate(params.from),
          lte: civilToDbDate(params.to),
        },
        ...(params.categoryId !== undefined
          ? { categoryId: params.categoryId }
          : {}),
      },
      select: {
        voucherNo: true,
        provisionalVoucherNo: true,
        expenseDate: true,
        amountPaisa: true,
        payeeName: true,
        method: true,
        description: true,
        status: true,
        category: { select: { name: true } },
      },
      orderBy: [{ expenseDate: "asc" }, { voucherNo: "asc" }],
    });

    let total = 0n;
    const rows: ReportCell[][] = vouchers.map((voucher) => {
      if (voucher.status !== "voided") total += voucher.amountPaisa;
      return [
        voucher.voucherNo ?? voucher.provisionalVoucherNo ?? "—",
        dbDateToCivil(voucher.expenseDate),
        voucher.category.name,
        voucher.payeeName ?? "",
        voucher.method,
        voucher.description ?? "",
        voucher.amountPaisa,
        voucher.status,
      ];
    });

    return {
      key: "expense-register",
      title: "Expense voucher register",
      subtitle: `${civilLabel(params.from)} – ${civilLabel(params.to)} · ${vouchers.length} voucher(s)`,
      footnote: "Voided vouchers are listed but excluded from the total.",
      sections: [
        {
          columns: [
            { header: "Voucher", width: 14 },
            { header: "Date", kind: "date" },
            { header: "Category", width: 18 },
            { header: "Payee", width: 20 },
            { header: "Method", width: 12 },
            { header: "Description", width: 26 },
            { header: "Amount", kind: "money" },
            { header: "Status", width: 10 },
          ],
          rows,
          totals: [
            "Total (non-void)",
            null,
            null,
            null,
            null,
            null,
            total,
            null,
          ],
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * revenue-trend (S) — 12-month window ending at `endMonth`
 * -------------------------------------------------------------------------- */

export interface RevenueTrendParams {
  endMonth: MonthKey;
}

export async function resolveRevenueTrend(
  ctx: TenantContext,
  params: RevenueTrendParams,
): Promise<TabularReport> {
  let cursor = params.endMonth;
  const months: MonthKey[] = [];
  for (let i = 0; i < 12; i += 1) {
    months.unshift(cursor);
    cursor = previousMonthKey(cursor);
  }
  const finance = await loadMonthlyFinance(ctx, months);

  let billed = 0n;
  let collected = 0n;
  let expenses = 0n;
  const rows: ReportCell[][] = finance.map((month) => {
    billed += month.billedPaisa;
    collected += month.collectedPaisa;
    expenses += month.expensePaisa;
    return [
      monthLabel(month.month),
      month.billedPaisa,
      month.collectedPaisa,
      month.expensePaisa,
      month.netPaisa,
      month.provisional ? "provisional" : "closed",
    ];
  });

  return {
    key: "revenue-trend",
    title: "Revenue report (12-month trend)",
    subtitle: `${monthLabel(months[0] ?? "")} – ${monthLabel(params.endMonth)}`,
    footnote:
      "Closed months are monthly_finance_summaries snapshots; open months are live and provisional.",
    sections: [
      {
        columns: [
          { header: "Month", width: 16 },
          { header: "Billed", kind: "money" },
          { header: "Collected", kind: "money" },
          { header: "Expenses", kind: "money" },
          { header: "Net", kind: "money" },
          { header: "Basis", width: 11 },
        ],
        rows,
        totals: [
          "Total",
          billed,
          collected,
          expenses,
          collected - expenses,
          null,
        ],
      },
    ],
  };
}

/* -------------------------------------------------------------------------- *
 * profit-loss (S) — month range with category breakdown
 * -------------------------------------------------------------------------- */

export interface ProfitLossParams {
  fromMonth: MonthKey;
  toMonth: MonthKey;
}

export async function resolveProfitLoss(
  ctx: TenantContext,
  params: ProfitLossParams,
): Promise<TabularReport> {
  const months = monthKeysBetween(params.fromMonth, params.toMonth);
  const finance = await loadMonthlyFinance(ctx, months);

  let collected = 0n;
  let billed = 0n;
  let expenses = 0n;
  const monthRows: ReportCell[][] = finance.map((month) => {
    collected += month.collectedPaisa;
    billed += month.billedPaisa;
    expenses += month.expensePaisa;
    return [
      monthLabel(month.month),
      month.collectedPaisa,
      month.expensePaisa,
      month.netPaisa,
      month.provisional ? "provisional" : "closed",
    ];
  });

  const categoryTotals = new Map<string, Paisa>();
  for (const month of finance) {
    for (const [name, amount] of Object.entries(month.expenseByCategory)) {
      categoryTotals.set(name, (categoryTotals.get(name) ?? 0n) + amount);
    }
  }
  const categoryRows: ReportCell[][] = [...categoryTotals.entries()]
    .sort(([, a], [, b]) => (a === b ? 0 : a > b ? -1 : 1))
    .map(([name, amount]) => [name, amount]);

  return {
    key: "profit-loss",
    title: "Profit & loss",
    subtitle: `${monthLabel(params.fromMonth)} – ${monthLabel(params.toMonth)}`,
    footnote:
      "Cash basis: revenue is fees COLLECTED in the period, not billed dues " +
      "(billed shown for reference). Open months are provisional until close.",
    preamble: [
      { label: "Revenue (collected)", value: paisaLabel(collected) },
      { label: "Expenses", value: paisaLabel(expenses) },
      { label: "Net", value: paisaLabel(collected - expenses) },
      { label: "Billed (reference)", value: paisaLabel(billed) },
    ],
    sections: [
      {
        heading: "By month",
        columns: [
          { header: "Month", width: 16 },
          { header: "Revenue (collected)", kind: "money" },
          { header: "Expenses", kind: "money" },
          { header: "Net", kind: "money" },
          { header: "Basis", width: 11 },
        ],
        rows: monthRows,
        totals: ["Total", collected, expenses, collected - expenses, null],
      },
      {
        heading: "Expenses by category",
        columns: [
          { header: "Category", width: 26 },
          { header: "Amount", kind: "money" },
        ],
        rows: categoryRows,
        totals: ["Total", expenses],
      },
    ],
  };
}

function paisaLabel(paisa: Paisa): string {
  const negative = paisa < 0n;
  const abs = negative ? -paisa : paisa;
  return `${negative ? "-" : ""}Rs ${(abs / 100n).toLocaleString("en-PK")}.${(
    abs % 100n
  )
    .toString()
    .padStart(2, "0")}`;
}
