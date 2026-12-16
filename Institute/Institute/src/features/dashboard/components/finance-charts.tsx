"use client";

import dynamic from "next/dynamic";
import { ChartColumnIcon, ChartPieIcon } from "lucide-react";

import { Skeleton } from "@/components/ui/skeleton";
import { useMirrorValue, useWidgetMode } from "@/features/dashboard/hooks";
import {
  computeCollectionTrend,
  computeExpenseBreakdown,
} from "@/features/dashboard/mirror-compute";
import type {
  CollectionPoint,
  ExpenseSlice,
  MonthKey,
} from "@/features/dashboard/types";
import {
  AsOfBadge,
  WidgetFrame,
  WidgetSkeleton,
} from "@/features/dashboard/components/widget-frame";

/**
 * Chart widget boundaries (07 §6.3 #6/#7). recharts is the heaviest UI
 * dependency, so the actual chart components load lazily (06 §8.1) and the
 * frame streams instantly. Offline: same numbers from the mirror + badge.
 */

const chartFallback = () => <Skeleton className="h-56 w-full" />;

const MonthBarChart = dynamic(
  () =>
    import("@/components/charts/month-bar-chart").then((m) => m.MonthBarChart),
  { ssr: false, loading: chartFallback },
);

const CategoryDonutChart = dynamic(
  () =>
    import("@/components/charts/category-donut-chart").then(
      (m) => m.CategoryDonutChart,
    ),
  { ssr: false, loading: chartFallback },
);

/* ---------------------------------- #6 ----------------------------------- */

export function CollectionTrendWidget({
  server,
  months,
  timezone,
}: {
  /** Absent in the offline shell (05 §1.4) — the mirror recompute stands alone. */
  server?: CollectionPoint[];
  months: MonthKey[];
  timezone: string;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) =>
      computeCollectionTrend(await db.fee_payments.toArray(), months, timezone),
    [months.join(","), timezone],
  );
  const points = mirror ? (local ?? server) : (server ?? local);
  if (points === undefined) return <WidgetSkeleton lines={6} />;
  const empty = points.every((p) => p.collectedPaisa === 0);
  return (
    <WidgetFrame
      title="Fee collection — last 6 months"
      icon={ChartColumnIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/fees"
      footerLabel="Open fees"
    >
      {empty ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          No confirmed collections in this window yet.
        </p>
      ) : (
        <MonthBarChart
          label="Collected"
          data={points.map((p) => ({ month: p.month, valuePaisa: p.collectedPaisa }))}
        />
      )}
    </WidgetFrame>
  );
}

/* ---------------------------------- #7 ----------------------------------- */

export function ExpenseBreakdownWidget({
  server,
  monthKey,
}: {
  server?: ExpenseSlice[];
  monthKey: MonthKey;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) =>
      computeExpenseBreakdown(
        await db.expense_vouchers.toArray(),
        await db.expense_categories.toArray(),
        monthKey,
      ),
    [monthKey],
  );
  const slices = mirror ? (local ?? server) : (server ?? local);
  if (slices === undefined) return <WidgetSkeleton lines={6} />;
  return (
    <WidgetFrame
      title="Expenses by category — this month"
      icon={ChartPieIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/expenses"
      footerLabel="Open expenses"
    >
      {slices.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          No expenses recorded this month.
        </p>
      ) : (
        <CategoryDonutChart
          data={slices.map((s) => ({
            key: s.categoryId,
            name: s.category,
            valuePaisa: s.amountPaisa,
          }))}
        />
      )}
    </WidgetFrame>
  );
}
