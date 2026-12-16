import type { Metadata } from "next";

import { TeacherDetailScreen } from "@/features/teachers/components/teacher-detail-screen";

export const metadata: Metadata = {
  title: "Teacher profile",
};

/**
 * Class-B offline shell (06 §2.1). The page never awaits `params` — the
 * client island reads the segment via `useParams()`, so the shell stays
 * fully static and the profile renders from the Dexie mirror offline.
 */
export default function TeacherDetailPage() {
  return <TeacherDetailScreen />;
}
