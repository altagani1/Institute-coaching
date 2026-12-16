"use client";

import { useParams } from "next/navigation";

import { StudentAttendanceStatement } from "@/features/attendance/components/student-attendance-statement";

/**
 * App-layer composition seam: features may not import other features
 * (ADR-1), so the routing shell injects the attendance module's statement
 * into the students profile's attendance tab. Resolves `studentId` from the
 * URL client-side so the page shell stays static (Class B, 06 §2.1).
 */
export function StudentAttendanceTab({
  studentId: studentIdProp,
}: {
  /** Param override for the offline shell's route map (05 §1.4). */
  studentId?: string;
} = {}) {
  const params = useParams<{ studentId: string }>();
  const studentId = studentIdProp ?? params?.studentId;
  if (typeof studentId !== "string" || studentId === "") return null;
  return <StudentAttendanceStatement studentId={studentId} />;
}
