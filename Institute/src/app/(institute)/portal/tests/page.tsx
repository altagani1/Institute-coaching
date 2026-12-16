import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { MyTests } from "@/features/portal/components/my-tests";

export const metadata: Metadata = {
  title: "Tests & marks",
};

/**
 * `/portal/tests` (07 §7.2) — the teacher's tests across sessions with
 * marks progress and enter-marks deep links; test creation reuses the
 * test-sessions dialog with scope-locked pickers (online-only), marks
 * entry stays offline in `/marks`.
 */
export default function PortalTestsPage() {
  return (
    <>
      <PageHeader
        title="Tests & marks"
        description="Your tests across sessions — enter marks, or schedule a new test."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <MyTests />
      </Suspense>
    </>
  );
}
