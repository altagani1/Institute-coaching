import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { TestSessionsScreen } from "@/features/test-sessions/components/sessions-screen";

export const metadata: Metadata = {
  title: "Test Sessions",
};

/**
 * Test sessions (08 §5.2) — sessions DataTable → session detail. Reads the
 * Dexie mirror (Category R: offline-viewable); writes are online Server
 * Actions.
 */
export default function TestSessionsPage() {
  return (
    <>
      <PageHeader
        title="Test Sessions"
        description="Schedule exam windows, their per-class tests and grading."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <TestSessionsScreen />
      </Suspense>
    </>
  );
}
