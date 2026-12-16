import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { ReportsCatalog } from "@/features/reports/components/reports-catalog";
import { getReportsScreenData } from "@/features/reports/queries";

export const metadata: Metadata = {
  title: "Reports",
};

/**
 * /reports — the export catalog grid (08 §7.1), grouped Students /
 * Attendance / Finance / Academics, role-filtered server-side. Online-only
 * surface (sync spec §10): offline, format buttons disable with a tooltip.
 * Exports stream on demand — no files are stored, so there is no
 * "recently generated" list by design.
 */
export default function ReportsPage() {
  return (
    <>
      <PageHeader
        title="Reports"
        description="Cross-module reports with PDF, Excel and CSV export."
      />
      <Suspense fallback={<PageSkeleton />}>
        <ReportsCatalogLoader />
      </Suspense>
    </>
  );
}

async function ReportsCatalogLoader() {
  const data = await getReportsScreenData();
  return (
    <div className="flex flex-col gap-6">
      {data.role !== "teacher" ? (
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="secondary" size="sm">
            <Link href="/reports/defaulters">Defaulters</Link>
          </Button>
          {data.role === "admin" ? (
            <Button asChild variant="secondary" size="sm">
              <Link href="/reports/profit-loss">Profit &amp; loss</Link>
            </Button>
          ) : null}
        </div>
      ) : null}
      <ReportsCatalog
        reports={data.reports}
        options={data.options}
        defaultDate={data.today}
      />
    </div>
  );
}
