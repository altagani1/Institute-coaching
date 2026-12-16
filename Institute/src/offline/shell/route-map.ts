import type * as React from "react";

import {
  loadAttendanceRegisterScreen,
  loadAttendanceSummaryScreen,
  loadDashboardScreen,
  loadExpensesScreen,
  loadFeesLedgerScreen,
  loadFeesScreen,
  loadMarksScreen,
  loadNewAdmissionScreen,
  loadPortalAttendanceScreen,
  loadPortalHomeScreen,
  loadPortalProfileScreen,
  loadPortalSalaryScreen,
  loadPortalStudentsScreen,
  loadPortalTestsScreen,
  loadStaffAttendanceScreen,
  loadStudentProfileScreen,
  loadStudentsScreen,
} from "@/offline/shell/shell-screens";

/**
 * The offline shell route map (05 §1.4, binding): pattern → lazy-loaded
 * screen component from `src/features/<module>/components`. The `/shell` document
 * is the SW's offline navigation fallback; its router reads
 * `location.pathname` and renders the matching offline-capable screen —
 * the SAME component the real App Router route renders online, so there is
 * exactly one implementation of every offline screen.
 *
 * Maintained BY HAND, one line per offline screen (accepted cost, 05 §1.4);
 * `route-map.test.ts` pins coverage of every offline-capable module
 * (sync-decision §10) and that every entry resolves to a component.
 *
 * Unmapped paths render the calm offline explainer (shell-router.tsx) with
 * links to the offline-capable areas.
 */

/** Every shell screen receives the params captured from the pathname. */
export interface ShellScreenProps {
  params: Record<string, string>;
}

export type ShellScreenComponent = React.ComponentType<ShellScreenProps>;

export interface ShellRouteEntry {
  /** Exact-segment pattern; `:name` captures one non-empty segment. */
  pattern: string;
  /** PageHeader chrome (mirrors the real page); omitted = screen owns it. */
  title?: string;
  description?: string;
  load: () => Promise<ShellScreenComponent>;
}

export const SHELL_ROUTES: readonly ShellRouteEntry[] = [
  {
    pattern: "/dashboard",
    title: "Dashboard",
    description: "Today's attendance, collections, and activity at a glance.",
    load: loadDashboardScreen,
  },
  // ---- students -----------------------------------------------------------
  {
    pattern: "/students",
    title: "Students",
    description: "Admissions, profiles, guardians, and enrollment.",
    load: loadStudentsScreen,
  },
  { pattern: "/students/new", load: loadNewAdmissionScreen },
  { pattern: "/students/:studentId", load: loadStudentProfileScreen },
  // ---- attendance -----------------------------------------------------------
  {
    pattern: "/attendance",
    title: "Attendance",
    description:
      "Everyone is present unless marked otherwise — tap a student to change.",
    load: loadAttendanceRegisterScreen,
  },
  {
    pattern: "/attendance/staff",
    title: "Staff attendance",
    description:
      "One institute-wide sheet per day. Leave requests await admin approval.",
    load: loadStaffAttendanceScreen,
  },
  {
    pattern: "/attendance/summary",
    title: "Attendance summary",
    description: "Month at a glance — tap a day to open its register.",
    load: loadAttendanceSummaryScreen,
  },
  // ---- fees -----------------------------------------------------------------
  { pattern: "/fees", load: loadFeesScreen },
  { pattern: "/fees/students/:studentId", load: loadFeesLedgerScreen },
  // ---- expenses --------------------------------------------------------------
  { pattern: "/expenses", load: loadExpensesScreen },
  // ---- marks ----------------------------------------------------------------
  {
    pattern: "/marks",
    title: "Marks",
    description:
      "Pick a session and test, then enter marks — Enter moves down, ‘a’ toggles absent.",
    load: loadMarksScreen,
  },
  // ---- teacher portal --------------------------------------------------------
  {
    pattern: "/portal",
    title: "My portal",
    description:
      "Your day at a glance — periods, attendance, marks and announcements.",
    load: loadPortalHomeScreen,
  },
  {
    pattern: "/portal/attendance",
    title: "My attendance",
    description: "Registers you marked and your own attendance record.",
    load: loadPortalAttendanceScreen,
  },
  {
    pattern: "/portal/students",
    title: "My students",
    description: "Rosters of your assigned sections — tap a student for the profile.",
    load: loadPortalStudentsScreen,
  },
  {
    pattern: "/portal/tests",
    title: "Tests & marks",
    description: "Your tests across sessions — enter marks, or schedule a new test.",
    load: loadPortalTestsScreen,
  },
  {
    pattern: "/portal/salary",
    title: "My salary",
    description: "Your payslips — the PDF is available once a slip is paid.",
    load: loadPortalSalaryScreen,
  },
  {
    pattern: "/portal/profile",
    title: "My profile",
    description:
      "Your record as the institute keeps it — ask the admin for corrections.",
    load: loadPortalProfileScreen,
  },
];

/* -------------------------------------------------------------------------- *
 * Matching
 * -------------------------------------------------------------------------- */

export interface ShellRouteMatch {
  entry: ShellRouteEntry;
  params: Record<string, string>;
}

/** Strip query/hash and a trailing slash (except the root path). */
export function normalizePathname(pathname: string): string {
  const bare = pathname.split(/[?#]/, 1)[0] ?? pathname;
  if (bare.length > 1 && bare.endsWith("/")) return bare.slice(0, -1);
  return bare === "" ? "/" : bare;
}

function matchPattern(
  pattern: string,
  pathname: string,
): Record<string, string> | null {
  const patternSegments = pattern.split("/");
  const pathSegments = pathname.split("/");
  if (patternSegments.length !== pathSegments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternSegments.length; i += 1) {
    const expected = patternSegments[i] ?? "";
    const actual = pathSegments[i] ?? "";
    if (expected.startsWith(":")) {
      if (actual === "") return null;
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

/** First matching entry (the map is ordered; literals precede params). */
export function matchShellRoute(pathname: string): ShellRouteMatch | null {
  const normalized = normalizePathname(pathname);
  for (const entry of SHELL_ROUTES) {
    const params = matchPattern(entry.pattern, normalized);
    if (params !== null) return { entry, params };
  }
  return null;
}
