import type { Metadata } from "next";

import { TeachersScreen } from "@/features/teachers/components/teachers-screen";

export const metadata: Metadata = {
  title: "Teachers",
};

/**
 * Class-B offline shell (06 §2.1): a static page composing one client
 * island; all data comes from the Dexie mirror inside `TeachersScreen`.
 */
export default function TeachersPage() {
  return <TeachersScreen />;
}
