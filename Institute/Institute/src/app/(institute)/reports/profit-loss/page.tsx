import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ProfitLossView } from "@/features/reports/components/profit-loss-view";
import { getProfitLossScreenData } from "@/features/reports/queries";

export const metadata: Metadata = {
  title: "Profit & loss",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * /reports/profit-loss — first-class P&L screen (08 §7.2 strategy S):
 * closed months from `monthly_finance_summaries`, the open month live and
 * flagged provisional; month cards + category breakdown + net trend. The
 * month-range form is a plain GET form — the whole screen stays an RSC.
 */
export default function ProfitLossPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  return (
    <>
      <PageHeader
        title="Profit & loss"
        description="Monthly income vs. expenses (cash basis)."
      />
      <Suspense fallback={<PageSkeleton />}>
        <ProfitLossLoader searchParams={searchParams} />
      </Suspense>
    </>
  );
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function ProfitLossLoader({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const data = await getProfitLossScreenData({
    from: first(params["from"]),
    to: first(params["to"]),
  });

  return (
    <div className="flex flex-col gap-6">
      <form
        method="GET"
        className="flex flex-wrap items-end gap-3 rounded-lg border p-3"
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="pl-from">From month</Label>
          <Input
            id="pl-from"
            name="from"
            type="month"
            defaultValue={data.fromMonth}
            className="w-40"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="pl-to">To month</Label>
          <Input
            id="pl-to"
            name="to"
            type="month"
            defaultValue={data.toMonth}
            className="w-40"
          />
        </div>
        <Button type="submit" variant="secondary">
          Apply
        </Button>
      </form>
      <ProfitLossView
        months={data.months}
        fromMonth={data.fromMonth}
        toMonth={data.toMonth}
      />
    </div>
  );
}
