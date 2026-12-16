import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { AttendanceRegister } from "@/features/attendance/components/attendance-register";

export const metadata: Metadata = {
  title: "Attendance",
};

/**
 * Daily register (07 §5.2) — Class B offline shell (06 §2.1): a static
 * prerendered page composing client islands that read the Dexie mirror.
 * No session/server data touches the render path; `<Suspense>` covers the
 * nuqs `useQueryState` island during prerender.
 */
export default function AttendancePage() {
  return (
    <>
      <PageHeader
        title="Attendance"
        description="Everyone is present unless marked otherwise — tap a student to change."
        actions={
          <div className="flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href="/attendance/summary">Monthly summary</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link href="/attendance/staff">Staff attendance</Link>
            </Button>
          </div>
        }
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <AttendanceRegister />
      </Suspense>
    </>
  );
}
