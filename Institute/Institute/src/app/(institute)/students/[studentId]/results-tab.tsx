"use client";

import { useParams } from "next/navigation";

import { usePermission } from "@/hooks/use-permission";
import { StudentResults } from "@/features/marks/components/student-results";

/**
 * App-layer composition seam (ADR-1): the routing shell injects the marks
 * module's result history into the student profile's Results tab — the same
 * pattern as the attendance and fees tabs. Requires `marks:read` (teachers
 * are additionally scoped server-side via `teacher_assignments`).
 */
export function StudentResultsTab({
  studentId: studentIdProp,
}: {
  /** Param override for the offline shell's route map (05 §1.4). */
  studentId?: string;
} = {}) {
  const canRead = usePermission("marks:read");
  const params = useParams<{ studentId: string }>();
  const studentId = studentIdProp ?? params?.studentId;
  if (!canRead || typeof studentId !== "string" || studentId === "") {
    return null;
  }
  return <StudentResults studentId={studentId} />;
}
