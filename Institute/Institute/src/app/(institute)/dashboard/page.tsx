import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import {
  DashboardScreen,
  DashboardSkeleton,
} from "@/features/dashboard/components/dashboard-screen";

export const metadata: Metadata = {
  title: "Dashboard",
};

/**
 * Role-aware dashboard (07 §6): the page itself is a static shell that
 * streams instantly under `cacheComponents`; the single dynamic hole reads
 * the session once (getDashboardContext) and composes one `'use cache'`
 * widget per Suspense boundary. Offline, each widget's client boundary
 * recomputes from the Dexie mirror with an "as of last sync" badge.
 */
export default function DashboardPage() {
  return (
    <>
      <PageHeader
        title="Dashboard"
        description="Today's attendance, collections, and activity at a glance."
      />
      <Suspense fallback={<DashboardSkeleton />}>
        <DashboardScreen />
      </Suspense>
    </>
  );
}
