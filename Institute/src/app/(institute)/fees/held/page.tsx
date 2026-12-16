import type { Metadata } from "next";

import { HeldPaymentsScreen } from "@/features/fees/components/held-payments-screen";

export const metadata: Metadata = {
  title: "Held payments",
};

/**
 * /fees/held (08 §1.10): admin resolution surface for suspected duplicate
 * payments. The list reads the mirror; resolving is online-only
 * (`fees:approve` Server Actions).
 */
export default function HeldPaymentsPage() {
  return <HeldPaymentsScreen />;
}
