import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { MyAttendance } from "@/features/portal/components/my-attendance";

export const metadata: Metadata = {
  title: "My attendance",
};

/**
 * `/portal/attendance` (07 §7) — the teacher's attendance history (sheets
 * they marked, month view) plus their OWN staff attendance record. Marking
 * itself happens in the shared §5 register, pre-filtered via the deep links
 * here and on the portal home.
 */
export default function PortalAttendancePage() {
  return (
    <>
      <PageHeader
        title="My attendance"
        description="Registers you marked and your own attendance record."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/attendance">Mark attendance</Link>
          </Button>
        }
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <MyAttendance />
      </Suspense>
    </>
  );
}
