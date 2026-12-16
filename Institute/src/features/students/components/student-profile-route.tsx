"use client";

import type * as React from "react";

import { useParams } from "next/navigation";

import { PageSkeleton } from "@/components/states/page-skeleton";

import { StudentProfile } from "./student-profile";

/** Resolves the dynamic segment client-side so the page shell stays static. */
export function StudentProfileRoute({
  studentId: studentIdProp,
  attendanceTab,
  feesTab,
  resultsTab,
}: {
  /**
   * Param override for the offline shell (05 §1.4): the /shell document's
   * router captures the id from `location.pathname` — `useParams` reads the
   * /shell route's (empty) params there.
   */
  studentId?: string;
  /** App-layer-composed attendance statement (see StudentProfile). */
  attendanceTab?: React.ReactNode;
  /** App-layer-composed fees ledger (same composition seam). */
  feesTab?: React.ReactNode;
  /** App-layer-composed marks result history (same composition seam). */
  resultsTab?: React.ReactNode;
}) {
  const params = useParams<{ studentId: string }>();
  const studentId = studentIdProp ?? params?.studentId;
  if (typeof studentId !== "string" || studentId === "") {
    return <PageSkeleton />;
  }
  return (
    <StudentProfile
      studentId={studentId}
      attendanceTab={attendanceTab}
      feesTab={feesTab}
      resultsTab={resultsTab}
    />
  );
}
