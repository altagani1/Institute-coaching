import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { MyStudents } from "@/features/portal/components/my-students";

export const metadata: Metadata = {
  title: "My students",
};

/**
 * `/portal/students` (07 §7.2 "My classes → roster") — read-only rosters of
 * the teacher's assigned groups, from the Dexie mirror (offline).
 */
export default function PortalStudentsPage() {
  return (
    <>
      <PageHeader
        title="My students"
        description="Rosters of your assigned sections — tap a student for the profile."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <MyStudents />
      </Suspense>
    </>
  );
}
