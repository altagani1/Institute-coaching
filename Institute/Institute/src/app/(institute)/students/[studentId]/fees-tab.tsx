"use client";

import { useParams } from "next/navigation";

import { usePermission } from "@/hooks/use-permission";
import { StudentLedger } from "@/features/fees/components/student-ledger";
import { useOfflineDb } from "@/features/fees/hooks";

/**
 * App-layer composition seam (ADR-1): features may not import other
 * features, so the routing shell injects the fees module's ledger into the
 * student profile's Fees tab — the same pattern the attendance tab uses.
 * Teachers hold no fees permissions (ADR-5 row 7), so they see nothing.
 */
export function StudentFeesTab({
  studentId: studentIdProp,
}: {
  /** Param override for the offline shell's route map (05 §1.4). */
  studentId?: string;
} = {}) {
  const db = useOfflineDb();
  const canRead = usePermission("fees:read");
  const params = useParams<{ studentId: string }>();
  const studentId = studentIdProp ?? params?.studentId;
  if (!canRead || db === null || typeof studentId !== "string" || studentId === "") {
    return null;
  }
  return <StudentLedger db={db} studentId={studentId} embedded />;
}
