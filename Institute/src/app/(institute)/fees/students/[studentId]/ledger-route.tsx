"use client";

import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { StudentLedger } from "@/features/fees/components/student-ledger";
import { useOfflineDb } from "@/features/fees/hooks";

/** Resolves the dynamic segment client-side so the page shell stays static. */
export function FeesLedgerRoute({
  studentId: studentIdProp,
}: {
  /** Param override for the offline shell's route map (05 §1.4). */
  studentId?: string;
} = {}) {
  const db = useOfflineDb();
  const params = useParams<{ studentId: string }>();
  const studentId = studentIdProp ?? params?.studentId;

  if (db === null || typeof studentId !== "string" || studentId === "") {
    return <PageSkeleton statCards={4} table tableRows={6} />;
  }
  return (
    <div className="space-y-3">
      <Button asChild variant="ghost" size="sm" className="-ms-2">
        <Link href="/fees?tab=dues">
          <ArrowLeftIcon />
          Back to dues
        </Link>
      </Button>
      <StudentLedger db={db} studentId={studentId} />
    </div>
  );
}
