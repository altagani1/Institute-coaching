import type { Metadata } from "next";

import { TimetableScreen } from "@/features/classes/components/timetable-screen";

export const metadata: Metadata = {
  title: "Timetable",
};

/**
 * Class-B offline shell — timetable view is offline (pull-only mirror);
 * edits inside the screen are online-only Server Actions (07 §1.5).
 */
export default function TimetablePage() {
  return <TimetableScreen />;
}
