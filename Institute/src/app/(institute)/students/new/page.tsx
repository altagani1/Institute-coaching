import type { Metadata } from "next";

import { AdmissionWizard } from "@/features/students/components/admission-wizard";

export const metadata: Metadata = {
  title: "New admission",
};

/**
 * Admission wizard route — fully offline-capable (07 §3.2): a static
 * Class-B shell; the wizard enqueues ONE `students.admit` outbox mutation.
 */
export default function NewStudentPage() {
  return <AdmissionWizard />;
}
