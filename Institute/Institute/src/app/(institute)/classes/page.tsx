import type { Metadata } from "next";

import { ClassesScreen } from "@/features/classes/components/classes-screen";

export const metadata: Metadata = {
  title: "Classes",
};

/**
 * Class-B offline shell (06 §2.1): a static page composing one client
 * island; all data comes from the Dexie mirror inside `ClassesScreen`.
 */
export default function ClassesPage() {
  return <ClassesScreen />;
}
