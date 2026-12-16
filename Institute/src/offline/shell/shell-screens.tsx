"use client";

import type { ShellScreenComponent } from "@/offline/shell/route-map";

/**
 * Lazy loader factories for the shell route map (05 §1.4): each factory
 * dynamically imports the SAME feature screen component the real App Router
 * route renders — the shell never forks UIs — and adapts captured pathname
 * params to the component's props (the real routes resolve them with
 * `useParams`, which reads the /shell route's empty params here, so the
 * screens accept a surgical `studentId` override).
 *
 * Dynamic imports keep code-splitting intact: the shell document only loads
 * the one screen the current pathname needs. `warmupShell()` calls every
 * factory once (online, post-registration) so all screen chunks land in the
 * SW's runtime cache before the device ever goes offline.
 */

/* ---- dashboard ------------------------------------------------------------ */

export async function loadDashboardScreen(): Promise<ShellScreenComponent> {
  const { DashboardOffline } = await import(
    "@/features/dashboard/components/dashboard-offline"
  );
  return DashboardOffline;
}

/* ---- students ------------------------------------------------------------- */

export async function loadStudentsScreen(): Promise<ShellScreenComponent> {
  const { StudentsScreen } = await import(
    "@/features/students/components/students-screen"
  );
  return StudentsScreen;
}

export async function loadNewAdmissionScreen(): Promise<ShellScreenComponent> {
  const { AdmissionWizard } = await import(
    "@/features/students/components/admission-wizard"
  );
  return AdmissionWizard;
}

export async function loadStudentProfileScreen(): Promise<ShellScreenComponent> {
  // The app layer composes cross-feature tabs into the profile (ADR-1 seam);
  // the shell reuses those exact seam components with the param override.
  const [
    { StudentProfileRoute },
    { StudentAttendanceTab },
    { StudentFeesTab },
    { StudentResultsTab },
  ] = await Promise.all([
    import("@/features/students/components/student-profile-route"),
    import("@/app/(institute)/students/[studentId]/attendance-tab"),
    import("@/app/(institute)/students/[studentId]/fees-tab"),
    import("@/app/(institute)/students/[studentId]/results-tab"),
  ]);
  return function StudentProfileShellScreen({ params }) {
    const studentId = params["studentId"];
    return (
      <StudentProfileRoute
        studentId={studentId}
        attendanceTab={<StudentAttendanceTab studentId={studentId} />}
        feesTab={<StudentFeesTab studentId={studentId} />}
        resultsTab={<StudentResultsTab studentId={studentId} />}
      />
    );
  };
}

/* ---- attendance ------------------------------------------------------------ */

export async function loadAttendanceRegisterScreen(): Promise<ShellScreenComponent> {
  const { AttendanceRegister } = await import(
    "@/features/attendance/components/attendance-register"
  );
  return AttendanceRegister;
}

export async function loadStaffAttendanceScreen(): Promise<ShellScreenComponent> {
  const { StaffRegister } = await import(
    "@/features/attendance/components/staff-register"
  );
  return StaffRegister;
}

export async function loadAttendanceSummaryScreen(): Promise<ShellScreenComponent> {
  const { AttendanceSummary } = await import(
    "@/features/attendance/components/attendance-summary"
  );
  return AttendanceSummary;
}

/* ---- fees ------------------------------------------------------------------ */

export async function loadFeesScreen(): Promise<ShellScreenComponent> {
  const { FeesScreen } = await import("@/features/fees/components/fees-screen");
  return FeesScreen;
}

export async function loadFeesLedgerScreen(): Promise<ShellScreenComponent> {
  const { FeesLedgerRoute } = await import(
    "@/app/(institute)/fees/students/[studentId]/ledger-route"
  );
  return function FeesLedgerShellScreen({ params }) {
    return <FeesLedgerRoute studentId={params["studentId"]} />;
  };
}

/* ---- expenses ---------------------------------------------------------------- */

export async function loadExpensesScreen(): Promise<ShellScreenComponent> {
  const { ExpensesScreen } = await import(
    "@/features/expenses/components/expenses-screen"
  );
  return ExpensesScreen;
}

/* ---- marks ------------------------------------------------------------------- */

export async function loadMarksScreen(): Promise<ShellScreenComponent> {
  const { MarksScreen } = await import("@/features/marks/components/marks-screen");
  return MarksScreen;
}

/* ---- teacher portal ------------------------------------------------------------ */

export async function loadPortalHomeScreen(): Promise<ShellScreenComponent> {
  const { PortalHome } = await import("@/features/portal/components/portal-home");
  return PortalHome;
}

export async function loadPortalAttendanceScreen(): Promise<ShellScreenComponent> {
  const { MyAttendance } = await import(
    "@/features/portal/components/my-attendance"
  );
  return MyAttendance;
}

export async function loadPortalStudentsScreen(): Promise<ShellScreenComponent> {
  const { MyStudents } = await import("@/features/portal/components/my-students");
  return MyStudents;
}

export async function loadPortalTestsScreen(): Promise<ShellScreenComponent> {
  const { MyTests } = await import("@/features/portal/components/my-tests");
  return MyTests;
}

export async function loadPortalSalaryScreen(): Promise<ShellScreenComponent> {
  const { MySalary } = await import("@/features/portal/components/my-salary");
  return MySalary;
}

export async function loadPortalProfileScreen(): Promise<ShellScreenComponent> {
  const { MyProfile } = await import("@/features/portal/components/my-profile");
  return MyProfile;
}
