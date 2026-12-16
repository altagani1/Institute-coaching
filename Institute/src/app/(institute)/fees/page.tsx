import type { Metadata } from "next";

import { FeesScreen } from "@/features/fees/components/fees-screen";

export const metadata: Metadata = {
  title: "Fees",
};

/**
 * Class-B offline shell (06 §2.1): a static page composing one client
 * island. Collection, dues and receipts all read the Dexie mirror; the
 * `fees.recordPayment` write rides the outbox even when online (03 §1.1).
 */
export default function FeesPage() {
  return <FeesScreen />;
}
