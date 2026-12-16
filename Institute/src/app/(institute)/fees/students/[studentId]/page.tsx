import type { Metadata } from "next";

import { FeesLedgerRoute } from "./ledger-route";

export const metadata: Metadata = {
  title: "Student ledger",
};

/**
 * /fees/students/[studentId] (08 §1.8): Class-B offline shell — the page
 * reads NO params; the client island resolves `studentId` from the URL so
 * the shell stays static and the ledger renders from the mirror offline.
 */
export default function FeesStudentLedgerPage() {
  return <FeesLedgerRoute />;
}
