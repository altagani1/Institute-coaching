"use client";

import { CategoryDonutChart } from "@/components/charts/category-donut-chart";
import { MonthBarChart } from "@/components/charts/month-bar-chart";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { formatPKR } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { MonthFinanceView } from "@/features/reports/queries";
import { ExportButtons } from "@/features/reports/components/export-buttons";

/**
 * /reports/profit-loss body (08 §7.2 strategy S): month cards from
 * `monthly_finance_summaries` (open months live + "provisional"), the
 * expense category breakdown, and the net trend — reusing the dashboard
 * chart wrappers (06 §8.1). Cash basis, stated on screen (08 Open Q7).
 */

const MONTH_LABEL = new Intl.DateTimeFormat("en-PK", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

function monthLabel(monthKey: string): string {
  return MONTH_LABEL.format(new Date(`${monthKey}-01T00:00:00.000Z`));
}

function money(value: number): string {
  return formatPKR(BigInt(Math.trunc(value)));
}

export function ProfitLossView({
  months,
  fromMonth,
  toMonth,
}: {
  months: MonthFinanceView[];
  fromMonth: string;
  toMonth: string;
}) {
  const totals = months.reduce(
    (sum, month) => ({
      collected: sum.collected + month.collected,
      expenses: sum.expenses + month.expenses,
      net: sum.net + month.net,
    }),
    { collected: 0, expenses: 0, net: 0 },
  );

  const byCategory = new Map<string, number>();
  for (const month of months) {
    for (const [name, amount] of Object.entries(month.byCategory)) {
      byCategory.set(name, (byCategory.get(name) ?? 0) + amount);
    }
  }
  const slices = [...byCategory.entries()]
    .sort(([, a], [, b]) => b - a)
    .map(([name, valuePaisa]) => ({ key: name, name, valuePaisa }));

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-sm">
          Cash basis: revenue is fees <em>collected</em> in the period, not
          billed dues. Open months are provisional until monthly close.
        </p>
        <ExportButtons
          reportKey="profit-loss"
          formats={["pdf", "xlsx"]}
          params={{ fromMonth, toMonth }}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <SummaryCard label="Revenue (collected)" value={totals.collected} />
        <SummaryCard label="Expenses" value={totals.expenses} />
        <SummaryCard label="Net" value={totals.net} emphasize />
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {months.map((month) => (
          <Card key={month.month}>
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-base">
                  {monthLabel(month.month)}
                </CardTitle>
                {month.provisional ? (
                  <Badge variant="outline">provisional</Badge>
                ) : (
                  <Badge variant="secondary">closed</Badge>
                )}
              </div>
              <CardDescription>
                Billed {money(month.billed)} · Outstanding{" "}
                {money(month.outstanding)}
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-3 gap-2 text-sm">
              <div>
                <p className="text-muted-foreground">Collected</p>
                <p className="font-medium tabular-nums">
                  {money(month.collected)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">Expenses</p>
                <p className="font-medium tabular-nums">
                  {money(month.expenses)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">Net</p>
                <p
                  className={cn(
                    "font-semibold tabular-nums",
                    month.net < 0 && "text-destructive",
                  )}
                >
                  {money(month.net)}
                </p>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Net by month</CardTitle>
            <CardDescription>Collected minus expenses</CardDescription>
          </CardHeader>
          <CardContent>
            <MonthBarChart
              label="Net"
              data={months.map((month) => ({
                month: month.month,
                valuePaisa: month.net,
              }))}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Expenses by category</CardTitle>
            <CardDescription>Across the selected months</CardDescription>
          </CardHeader>
          <CardContent>
            {slices.length === 0 ? (
              <p className="text-muted-foreground py-10 text-center text-sm">
                No expenses in this range.
              </p>
            ) : (
              <CategoryDonutChart data={slices} />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function SummaryCard({
  label,
  value,
  emphasize = false,
}: {
  label: string;
  value: number;
  emphasize?: boolean;
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardDescription>{label}</CardDescription>
        <CardTitle
          className={cn(
            "text-2xl tabular-nums",
            emphasize && value < 0 && "text-destructive",
          )}
        >
          {money(value)}
        </CardTitle>
      </CardHeader>
    </Card>
  );
}
