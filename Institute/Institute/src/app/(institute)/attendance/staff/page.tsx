import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { StaffRegister } from "@/features/attendance/components/staff-register";

export const metadata: Metadata = {
  title: "Staff attendance",
};

/**
 * Teacher attendance register (07 §5.2, `sheet_type='teacher'`) — Class B
 * offline shell. Marking is admin-only (ADR-5 row 6); leave approvals are
 * online Server Actions inside the island.
 */
export default function StaffAttendancePage() {
  return (
    <>
      <PageHeader
        title="Staff attendance"
        description="One institute-wide sheet per day. Leave requests await admin approval."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/attendance">Student register</Link>
          </Button>
        }
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <StaffRegister />
      </Suspense>
    </>
  );
}
