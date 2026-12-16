import type { Metadata } from "next";

import { SessionsScreen } from "@/features/classes/components/sessions-screen";

export const metadata: Metadata = {
  title: "Sessions & batches",
};

/** Class-B offline shell — sessions & batches management (07 §1.2). */
export default function SessionsPage() {
  return <SessionsScreen />;
}
