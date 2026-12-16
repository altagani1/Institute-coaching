import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { AttendanceSummary } from "@/features/attendance/components/attendance-summary";

export const metadata: Metadata = {
  title: "Attendance summary",
};

/**
 * Monthly calendar summary per section + per-student statement (07 §5.2) —
 * Class B offline shell computing aggregates from the Dexie mirror.
 */
export default function AttendanceSummaryPage() {
  return (
    <>
      <PageHeader
        title="Attendance summary"
        description="Month at a glance — tap a day to open its register."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/attendance">Daily register</Link>
          </Button>
        }
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <AttendanceSummary />
      </Suspense>
    </>
  );
}
