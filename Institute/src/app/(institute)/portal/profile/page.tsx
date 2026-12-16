import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { MyProfile } from "@/features/portal/components/my-profile";

export const metadata: Metadata = {
  title: "My profile",
};

/**
 * `/portal/profile` (07 §7.2) — own teacher record + qualifications
 * (read-only; edits are the admin's teachers module) and the
 * change-password link.
 */
export default function PortalProfilePage() {
  return (
    <>
      <PageHeader
        title="My profile"
        description="Your record as the institute keeps it — ask the admin for corrections."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <MyProfile />
      </Suspense>
    </>
  );
}
