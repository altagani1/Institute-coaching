import type { Role } from "@/lib/permissions";

/**
 * The report/export catalog metadata (03 §10.2 + 08 §7.2 — the single
 * export inventory). Isomorphic on purpose: the server catalog
 * (`src/server/services/reports/catalog.ts`) attaches Zod schemas +
 * resolvers per key, and the `/reports` UI renders parameter forms and
 * format buttons from the same rows — one source of truth for keys, names,
 * groups, formats and role visibility.
 *
 * Role access (ADR-5 row 13, 08 §7.2): admin sees everything; receptionist
 * only the fees/admissions keys; teacher only own-scope attendance/marks
 * keys plus self-scoped timetable/salary-history. The server re-checks per
 * key (base permission + this role list + data scoping) — the client copy
 * only hides unusable UI.
 */

export const EXPORT_FORMATS = ["pdf", "xlsx", "csv"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const REPORT_GROUPS = [
  "students",
  "attendance",
  "finance",
  "academics",
] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export const REPORT_GROUP_LABELS: Record<ReportGroup, string> = {
  students: "Students",
  attendance: "Attendance",
  finance: "Finance",
  academics: "Academics",
};

/** Entity-backed pickers the /reports param forms know how to render. */
export type ReportPickerEntity =
  | "batch"
  | "class"
  | "section"
  | "subject"
  | "teacher"
  | "student"
  | "test-session"
  | "test"
  | "expense-category";

export type ReportParamField =
  | {
      name: string;
      label: string;
      kind: "picker";
      entity: ReportPickerEntity;
      required?: boolean;
    }
  | { name: string; label: string; kind: "date"; required?: boolean }
  | { name: string; label: string; kind: "month"; required?: boolean }
  | {
      name: string;
      label: string;
      kind: "number";
      required?: boolean;
      defaultValue?: number;
    }
  | {
      name: string;
      label: string;
      kind: "select";
      options: readonly { value: string; label: string }[];
      required?: boolean;
    };

export interface ReportMeta {
  key: string;
  name: string;
  description: string;
  group: ReportGroup;
  formats: readonly ExportFormat[];
  roles: readonly Role[];
  params: readonly ReportParamField[];
}

const ADMIN: readonly Role[] = ["admin"];
const ADMIN_RECEPTIONIST: readonly Role[] = ["admin", "receptionist"];
const ADMIN_TEACHER: readonly Role[] = ["admin", "teacher"];

const batch = (required = true): ReportParamField => ({
  name: "batchId",
  label: "Batch",
  kind: "picker",
  entity: "batch",
  required,
});
const clazz = (required = false): ReportParamField => ({
  name: "classId",
  label: "Class",
  kind: "picker",
  entity: "class",
  required,
});
const section = (required = true): ReportParamField => ({
  name: "sectionId",
  label: "Section",
  kind: "picker",
  entity: "section",
  required,
});
const student = (): ReportParamField => ({
  name: "studentId",
  label: "Student",
  kind: "picker",
  entity: "student",
  required: true,
});
const month = (name = "month", label = "Month"): ReportParamField => ({
  name,
  label,
  kind: "month",
  required: true,
});
const dateField = (
  name: string,
  label: string,
  required = true,
): ReportParamField => ({ name, label, kind: "date", required });

export const REPORT_CATALOG: readonly ReportMeta[] = [
  // ---- Students -----------------------------------------------------------
  {
    key: "students-roster",
    name: "Student roster",
    description: "Enrolled students with class, roll number and status.",
    group: "students",
    formats: ["xlsx", "csv", "pdf"],
    roles: ADMIN_RECEPTIONIST,
    params: [
      batch(false),
      clazz(),
      { ...section(false), required: false },
      {
        name: "status",
        label: "Status",
        kind: "select",
        options: [
          { value: "active", label: "Active" },
          { value: "inactive", label: "Inactive" },
          { value: "alumni", label: "Alumni" },
        ],
      },
    ],
  },
  {
    key: "student-profile",
    name: "Student profile",
    description: "One student's profile, guardians and enrollment history.",
    group: "students",
    formats: ["pdf"],
    roles: ADMIN_RECEPTIONIST,
    params: [student()],
  },
  {
    key: "admissions-register",
    name: "Admissions register",
    description: "Chronological register of admissions in a date range.",
    group: "students",
    formats: ["pdf", "xlsx"],
    roles: ADMIN_RECEPTIONIST,
    params: [dateField("from", "From"), dateField("to", "To")],
  },
  {
    key: "admissions",
    name: "Admission report",
    description: "Admissions with admission-fee billing status.",
    group: "students",
    formats: ["xlsx", "csv", "pdf"],
    roles: ADMIN_RECEPTIONIST,
    params: [dateField("from", "From"), dateField("to", "To")],
  },
  {
    key: "teachers-directory",
    name: "Teachers directory",
    description: "All teachers with qualifications and status.",
    group: "academics",
    formats: ["csv", "xlsx"],
    roles: ADMIN,
    params: [],
  },
  {
    key: "teacher-workload",
    name: "Teacher workload",
    description: "Assignments, sections and weekly periods per teacher.",
    group: "academics",
    formats: ["pdf", "xlsx"],
    roles: ADMIN,
    params: [batch()],
  },
  {
    key: "teacher-salary-history",
    name: "Teacher salary history",
    description: "Salary revisions and payslips for one teacher.",
    group: "finance",
    formats: ["pdf"],
    roles: ADMIN_TEACHER,
    params: [
      {
        name: "teacherId",
        label: "Teacher",
        kind: "picker",
        entity: "teacher",
        required: true,
      },
    ],
  },

  // ---- Attendance ---------------------------------------------------------
  {
    key: "attendance-absentees",
    name: "Absentee report",
    description: "All attendance exceptions for one day.",
    group: "attendance",
    formats: ["pdf", "csv"],
    roles: ADMIN_TEACHER,
    params: [dateField("date", "Date")],
  },
  {
    key: "attendance-register",
    name: "Monthly attendance register",
    description: "Day-by-day P/A/L grid for one section.",
    group: "attendance",
    formats: ["pdf", "xlsx"],
    roles: ADMIN_TEACHER,
    params: [section(), month(), batch(false)],
  },
  {
    key: "attendance-student-statement",
    name: "Student attendance statement",
    description: "One student's attendance record over a range.",
    group: "attendance",
    formats: ["pdf"],
    roles: ADMIN_TEACHER,
    params: [student(), dateField("from", "From"), dateField("to", "To")],
  },
  {
    key: "attendance-summary",
    name: "Attendance summary",
    description: "Per-section attendance aggregates over a range.",
    group: "attendance",
    formats: ["xlsx", "csv", "pdf"],
    roles: ADMIN_TEACHER,
    params: [
      dateField("from", "From"),
      dateField("to", "To"),
      clazz(),
      { ...section(false), required: false },
    ],
  },
  {
    key: "attendance-teacher-summary",
    name: "Teacher attendance summary",
    description: "Per-teacher monthly attendance counts.",
    group: "attendance",
    formats: ["xlsx"],
    roles: ADMIN,
    params: [month()],
  },
  {
    key: "teacher-attendance",
    name: "Teacher attendance report",
    description: "Monthly teacher summary plus the exception log.",
    group: "attendance",
    formats: ["xlsx", "pdf"],
    roles: ADMIN,
    params: [month()],
  },

  // ---- Finance ------------------------------------------------------------
  {
    key: "fee-collection-daily",
    name: "Daily collection register",
    description: "Receipts collected on one day, by method.",
    group: "finance",
    formats: ["pdf", "xlsx", "csv"],
    roles: ADMIN_RECEPTIONIST,
    params: [dateField("date", "Date")],
  },
  {
    key: "fee-collection-monthly",
    name: "Monthly fee report",
    description: "Billed / collected / outstanding for one month.",
    group: "finance",
    formats: ["xlsx", "pdf"],
    roles: ADMIN_RECEPTIONIST,
    params: [month()],
  },
  {
    key: "fee-outstanding",
    name: "Pending fees",
    description: "Every unsettled invoice with its balance.",
    group: "finance",
    formats: ["xlsx", "csv", "pdf"],
    roles: ADMIN_RECEPTIONIST,
    params: [clazz()],
  },
  {
    key: "defaulters-aging",
    name: "Defaulters (aging)",
    description: "Overdue balances bucketed by days overdue.",
    group: "finance",
    formats: ["xlsx", "csv", "pdf"],
    roles: ADMIN_RECEPTIONIST,
    params: [clazz()],
  },
  {
    key: "student-ledger",
    name: "Student ledger",
    description: "Invoice/payment ledger with running balance.",
    group: "finance",
    formats: ["pdf", "csv"],
    roles: ADMIN_RECEPTIONIST,
    params: [
      student(),
      dateField("from", "From", false),
      dateField("to", "To", false),
    ],
  },
  {
    key: "expense-by-category",
    name: "Expense report by category",
    description: "Category totals over a month range.",
    group: "finance",
    formats: ["pdf", "xlsx"],
    roles: ADMIN,
    params: [month("fromMonth", "From month"), month("toMonth", "To month")],
  },
  {
    key: "expense-register",
    name: "Expense voucher register",
    description: "Every voucher in a range, voids included.",
    group: "finance",
    formats: ["xlsx", "csv"],
    roles: ADMIN,
    params: [
      dateField("from", "From"),
      dateField("to", "To"),
      {
        name: "categoryId",
        label: "Category",
        kind: "picker",
        entity: "expense-category",
      },
    ],
  },
  {
    key: "salary-register",
    name: "Teacher salary register",
    description: "Payslips and linked vouchers for one period.",
    group: "finance",
    formats: ["xlsx", "pdf"],
    roles: ADMIN,
    params: [month()],
  },
  {
    key: "revenue-trend",
    name: "Revenue trend (12 months)",
    description: "Billed, collected, expenses and net by month.",
    group: "finance",
    formats: ["pdf", "xlsx"],
    roles: ADMIN,
    params: [month("endMonth", "Ending month")],
  },
  {
    key: "profit-loss",
    name: "Profit & loss",
    description: "Cash-basis P&L with category breakdown.",
    group: "finance",
    formats: ["pdf", "xlsx"],
    roles: ADMIN,
    params: [month("fromMonth", "From month"), month("toMonth", "To month")],
  },

  // ---- Academics ----------------------------------------------------------
  {
    key: "timetable-section",
    name: "Section timetable",
    description: "Weekly period grid for one section.",
    group: "academics",
    formats: ["pdf"],
    roles: ADMIN,
    params: [section(), batch()],
  },
  {
    key: "timetable-teacher",
    name: "Teacher timetable",
    description: "Weekly period grid for one teacher.",
    group: "academics",
    formats: ["pdf"],
    roles: ADMIN_TEACHER,
    params: [
      {
        name: "teacherId",
        label: "Teacher",
        kind: "picker",
        entity: "teacher",
        required: true,
      },
      batch(),
    ],
  },
  {
    key: "capacity-utilization",
    name: "Capacity utilization",
    description: "Enrollment vs. capacity per section.",
    group: "academics",
    formats: ["csv", "xlsx"],
    roles: ADMIN,
    params: [batch()],
  },
  {
    key: "subject-allocations",
    name: "Subject allocations",
    description: "Which teacher covers each section-subject.",
    group: "academics",
    formats: ["pdf", "xlsx"],
    roles: ADMIN,
    params: [batch()],
  },
  {
    key: "test-results",
    name: "Test result sheet",
    description: "Marks, grades and pass/fail for one test.",
    group: "academics",
    formats: ["pdf", "xlsx"],
    roles: ADMIN_TEACHER,
    params: [
      {
        name: "testId",
        label: "Test",
        kind: "picker",
        entity: "test",
        required: true,
      },
    ],
  },
  {
    key: "session-gazette",
    name: "Session gazette",
    description: "Class-wide results grid for a test session.",
    group: "academics",
    formats: ["pdf", "xlsx"],
    roles: ADMIN_TEACHER,
    params: [
      {
        name: "sessionId",
        label: "Test session",
        kind: "picker",
        entity: "test-session",
        required: true,
      },
      clazz(true),
      { ...section(false), required: false },
    ],
  },
  {
    key: "top-students",
    name: "Top students",
    description: "Best percentages across a test session.",
    group: "academics",
    formats: ["pdf", "xlsx"],
    roles: ADMIN_TEACHER,
    params: [
      {
        name: "sessionId",
        label: "Test session",
        kind: "picker",
        entity: "test-session",
        required: true,
      },
      {
        name: "limit",
        label: "How many",
        kind: "number",
        defaultValue: 10,
      },
    ],
  },
  {
    key: "report-cards",
    name: "Report cards (batch)",
    description: "One report card per student for a section.",
    group: "academics",
    formats: ["pdf"],
    roles: ADMIN_TEACHER,
    params: [
      {
        name: "sessionId",
        label: "Test session",
        kind: "picker",
        entity: "test-session",
        required: true,
      },
      clazz(true),
      section(),
    ],
  },
];

export type ReportKey = (typeof REPORT_CATALOG)[number]["key"];

const BY_KEY = new Map(REPORT_CATALOG.map((meta) => [meta.key, meta]));

export function reportMeta(key: string): ReportMeta | undefined {
  return BY_KEY.get(key);
}

export function reportsForRole(role: Role): ReportMeta[] {
  return REPORT_CATALOG.filter((meta) => meta.roles.includes(role));
}
