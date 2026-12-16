import type { Metadata } from "next";

import { SubjectsScreen } from "@/features/subjects/components/subjects-screen";

export const metadata: Metadata = {
  title: "Subjects",
};

/**
 * Class-B offline shell (06 §2.1): subject catalog + the teacher-assignment
 * matrix, reading the Dexie mirror inside `SubjectsScreen`.
 */
export default function SubjectsPage() {
  return <SubjectsScreen />;
}
