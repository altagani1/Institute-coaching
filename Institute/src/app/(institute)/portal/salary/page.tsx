import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { MySalary } from "@/features/portal/components/my-salary";

export const metadata: Metadata = {
  title: "My salary",
};

/**
 * `/portal/salary` (07 §7.2) — the teacher's own payslips from the mirror
 * (offline read); PDF downloads go through the salary-slips export route,
 * which re-checks the (own) scope server-side.
 */
export default function PortalSalaryPage() {
  return (
    <>
      <PageHeader
        title="My salary"
        description="Your payslips — the PDF is available once a slip is paid."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <MySalary />
      </Suspense>
    </>
  );
}
