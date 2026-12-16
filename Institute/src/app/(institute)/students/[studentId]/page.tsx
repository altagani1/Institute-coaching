import type { Metadata } from "next";

import { StudentProfileRoute } from "@/features/students/components/student-profile-route";

import { StudentAttendanceTab } from "./attendance-tab";
import { StudentFeesTab } from "./fees-tab";
import { StudentResultsTab } from "./results-tab";

export const metadata: Metadata = {
  title: "Student profile",
};

/**
 * Class-B offline shell (06 §2.1): the page itself reads NO params — the
 * client island resolves `studentId` from the URL (`useParams`), so the
 * shell stays fully static and the profile renders from the Dexie mirror
 * even offline.
 */
export default function StudentProfilePage() {
  return (
    <StudentProfileRoute
      attendanceTab={<StudentAttendanceTab />}
      feesTab={<StudentFeesTab />}
      resultsTab={<StudentResultsTab />}
    />
  );
}
