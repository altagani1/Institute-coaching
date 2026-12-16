import type { Metadata } from "next";

import { PageHeader } from "@/components/layout/page-header";
import { CreateInstituteForm } from "@/features/platform/components/create-institute-form";

export const metadata: Metadata = {
  title: "New institute",
};

/**
 * Create-institute wizard (one screen): provisioning runs through the
 * 02 §17.2 service via `createInstituteAction`; the temp password is shown
 * once on success. Static shell — the layout guard owns the session check.
 */
export default function NewInstitutePage() {
  return (
    <div className="mx-auto w-full max-w-2xl">
      <PageHeader
        title="New institute"
        description="Provision an institute and its first admin account."
      />
      <CreateInstituteForm />
    </div>
  );
}
