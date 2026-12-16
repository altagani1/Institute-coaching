import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { NewAdmissionButton } from "@/features/students/components/new-admission-button";
import { StudentsScreen } from "@/features/students/components/students-screen";

export const metadata: Metadata = {
  title: "Students",
};

/**
 * Class-B offline shell (06 §2.1): the PageHeader prerenders in the static
 * shell so the page is identifiable before hydration; the list island reads
 * the Dexie mirror inside `StudentsScreen`. `<Suspense>` covers the nuqs
 * `useQueryState` facets during prerender (same pattern as /attendance).
 */
export default function StudentsPage() {
  return (
    <>
      <PageHeader
        title="Students"
        description="Admissions, profiles, guardians, and enrollment."
        actions={<NewAdmissionButton />}
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <StudentsScreen />
      </Suspense>
    </>
  );
}
