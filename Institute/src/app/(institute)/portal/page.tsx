import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { PortalHome } from "@/features/portal/components/portal-home";

export const metadata: Metadata = {
  title: "Portal",
};

/**
 * `/portal` (07 §7.2 portal dashboard) — Class-B offline shell: a static
 * page composing client islands that read the Dexie mirror; today's
 * periods, class cards, pending marks, announcements and salary summary
 * all derive from the teacher pull bucket.
 */
export default function PortalPage() {
  return (
    <>
      <PageHeader
        title="My portal"
        description="Your day at a glance — periods, attendance, marks and announcements."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <PortalHome />
      </Suspense>
    </>
  );
}
