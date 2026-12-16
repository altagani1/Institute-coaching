import type { Metadata } from "next";

import { StructuresScreen } from "@/features/fees/components/structures-screen";

export const metadata: Metadata = {
  title: "Fee structures",
};

/**
 * /fees/structures (08 §1.2): effective-dated price lists. Reads come from
 * the mirror; creating/repricing are online-only admin Server Actions.
 */
export default function FeeStructuresPage() {
  return <StructuresScreen />;
}
