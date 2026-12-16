import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { DefaultersTable } from "@/features/reports/components/defaulters-table";
import { ExportButtons } from "@/features/reports/components/export-buttons";
import { getDefaultersScreenData } from "@/features/reports/queries";

export const metadata: Metadata = {
  title: "Defaulters",
};

/**
 * /reports/defaulters — first-class defaulters screen (08 §1.9 aging
 * buckets over live invoice balances, strategy L) with export buttons onto
 * the same `defaulters-aging` catalog key the grid renders.
 */
export default function DefaultersPage() {
  return (
    <>
      <PageHeader
        title="Defaulters"
        description="Students with overdue balances, bucketed by days overdue."
      />
      <Suspense fallback={<PageSkeleton />}>
        <DefaultersLoader />
      </Suspense>
    </>
  );
}

async function DefaultersLoader() {
  const data = await getDefaultersScreenData();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-sm">
          As of {data.asOf} · {data.rows.length} defaulter(s)
        </p>
        <ExportButtons
          reportKey="defaulters-aging"
          formats={["xlsx", "csv", "pdf"]}
          params={{}}
        />
      </div>
      <DefaultersTable rows={data.rows} />
    </div>
  );
}
