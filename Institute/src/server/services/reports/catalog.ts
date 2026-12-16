import { z } from "zod";

import type { CivilDate } from "@/lib/dates";
import type { Permission } from "@/lib/permissions";
import { reportMeta, type ReportMeta } from "@/lib/report-catalog";
import type { TenantContext } from "@/server/db/tenant";
import type { TabularReport } from "@/server/exports/tabular";
import {
  resolveCapacityUtilization,
  resolveSubjectAllocations,
  resolveTimetableSection,
  resolveTimetableTeacher,
} from "@/server/services/reports/academics";
import {
  resolveReportCards,
  resolveSessionGazette,
  resolveTestResults,
  resolveTopStudents,
} from "@/server/services/reports/assessment";
import {
  resolveAttendanceAbsentees,
  resolveAttendanceRegister,
  resolveAttendanceStudentStatement,
  resolveAttendanceSummary,
  resolveAttendanceTeacherSummary,
  resolveTeacherAttendance,
} from "@/server/services/reports/attendance";
import {
  resolveDefaultersAging,
  resolveFeeCollectionDaily,
  resolveFeeCollectionMonthly,
  resolveFeeOutstanding,
  resolveStudentLedger,
} from "@/server/services/reports/fees";
import {
  resolveExpenseByCategory,
  resolveExpenseRegister,
  resolveProfitLoss,
  resolveRevenueTrend,
} from "@/server/services/reports/finance";
import {
  CivilDateParam,
  MonthParam,
  UuidParam,
} from "@/server/services/reports/shared";
import {
  resolveAdmissions,
  resolveAdmissionsRegister,
  resolveStudentProfile,
  resolveStudentsRoster,
} from "@/server/services/reports/students";
import {
  resolveSalaryRegister,
  resolveTeacherSalaryHistory,
  resolveTeachersDirectory,
  resolveTeacherWorkload,
} from "@/server/services/reports/teachers";

/**
 * The server-side report registry (03 §10.2's single export inventory):
 * per key — Zod query schema, required base permissions (checked on TOP of
 * `reports:read` and the meta's role list), and the resolver. Metadata
 * (name/group/formats/roles/param form fields) is the isomorphic
 * `lib/report-catalog.ts` row; a unit test pins full coverage both ways.
 */

export interface ReportRuntime {
  /** Civil today in the institute timezone (defaulters as-of, filenames). */
  today: CivilDate;
}

export interface ReportDefinition {
  meta: ReportMeta;
  /** ADR-5 base permissions, ALL required (salary-register needs two). */
  permissions: readonly Permission[];
  params: z.ZodType;
  /** Called with `params.parse(query)` output — typed inside `define`. */
  resolve: (
    ctx: TenantContext,
    params: unknown,
    runtime: ReportRuntime,
  ) => Promise<TabularReport>;
}

function define<S extends z.ZodType>(
  key: string,
  permissions: readonly Permission[],
  params: S,
  resolve: (
    ctx: TenantContext,
    params: z.output<S>,
    runtime: ReportRuntime,
  ) => Promise<TabularReport>,
): ReportDefinition {
  const meta = reportMeta(key);
  if (meta === undefined) {
    throw new Error(`Report definition for unknown catalog key '${key}'`);
  }
  return {
    meta,
    permissions,
    params,
    resolve: (ctx, parsed, runtime) =>
      resolve(ctx, parsed as z.output<S>, runtime),
  };
}

const StudentStatusParam = z.enum(["active", "inactive", "alumni"]);

export const REPORT_DEFINITIONS: readonly ReportDefinition[] = [
  // ---- Students -----------------------------------------------------------
  define(
    "students-roster",
    ["students:read"],
    z.object({
      batchId: UuidParam.optional(),
      classId: UuidParam.optional(),
      sectionId: UuidParam.optional(),
      status: StudentStatusParam.optional(),
    }),
    (ctx, params) => resolveStudentsRoster(ctx, params),
  ),
  define(
    "student-profile",
    ["students:read"],
    z.object({ studentId: UuidParam }),
    (ctx, params) => resolveStudentProfile(ctx, params),
  ),
  define(
    "admissions-register",
    ["students:read"],
    z.object({ from: CivilDateParam, to: CivilDateParam }),
    (ctx, params) => resolveAdmissionsRegister(ctx, params),
  ),
  define(
    "admissions",
    ["students:read"],
    z.object({ from: CivilDateParam, to: CivilDateParam }),
    (ctx, params) => resolveAdmissions(ctx, params),
  ),
  define("teachers-directory", ["teachers:read"], z.object({}), (ctx) =>
    resolveTeachersDirectory(ctx),
  ),
  define(
    "teacher-workload",
    ["teachers:read"],
    z.object({ batchId: UuidParam }),
    (ctx, params) => resolveTeacherWorkload(ctx, params),
  ),
  define(
    "teacher-salary-history",
    ["teachers:read"],
    z.object({ teacherId: UuidParam }),
    (ctx, params) => resolveTeacherSalaryHistory(ctx, params),
  ),

  // ---- Attendance ---------------------------------------------------------
  define(
    "attendance-absentees",
    ["attendance:read"],
    z.object({ date: CivilDateParam }),
    (ctx, params) => resolveAttendanceAbsentees(ctx, params),
  ),
  define(
    "attendance-register",
    ["attendance:read"],
    z.object({
      sectionId: UuidParam,
      month: MonthParam,
      batchId: UuidParam.optional(),
    }),
    (ctx, params) => resolveAttendanceRegister(ctx, params),
  ),
  define(
    "attendance-student-statement",
    ["attendance:read"],
    z.object({
      studentId: UuidParam,
      from: CivilDateParam,
      to: CivilDateParam,
    }),
    (ctx, params) => resolveAttendanceStudentStatement(ctx, params),
  ),
  define(
    "attendance-summary",
    ["attendance:read"],
    z.object({
      from: CivilDateParam,
      to: CivilDateParam,
      classId: UuidParam.optional(),
      sectionId: UuidParam.optional(),
    }),
    (ctx, params) => resolveAttendanceSummary(ctx, params),
  ),
  define(
    "attendance-teacher-summary",
    ["teachers:read"],
    z.object({ month: MonthParam }),
    (ctx, params) => resolveAttendanceTeacherSummary(ctx, params),
  ),
  define(
    "teacher-attendance",
    ["teachers:read"],
    z.object({ month: MonthParam }),
    (ctx, params) => resolveTeacherAttendance(ctx, params),
  ),

  // ---- Finance ------------------------------------------------------------
  define(
    "fee-collection-daily",
    ["fees:read"],
    z.object({ date: CivilDateParam, collectedBy: UuidParam.optional() }),
    (ctx, params) => resolveFeeCollectionDaily(ctx, params),
  ),
  define(
    "fee-collection-monthly",
    ["fees:read"],
    z.object({ month: MonthParam }),
    (ctx, params) => resolveFeeCollectionMonthly(ctx, params),
  ),
  define(
    "fee-outstanding",
    ["fees:read"],
    z.object({ classId: UuidParam.optional() }),
    (ctx, params) => resolveFeeOutstanding(ctx, params),
  ),
  define(
    "defaulters-aging",
    ["fees:read"],
    z.object({ classId: UuidParam.optional() }),
    (ctx, params, runtime) =>
      resolveDefaultersAging(ctx, params, runtime.today),
  ),
  define(
    "student-ledger",
    ["fees:read"],
    z.object({
      studentId: UuidParam,
      from: CivilDateParam.optional(),
      to: CivilDateParam.optional(),
    }),
    (ctx, params) => resolveStudentLedger(ctx, params),
  ),
  define(
    "expense-by-category",
    ["expenses:read"],
    z.object({ fromMonth: MonthParam, toMonth: MonthParam }),
    (ctx, params) => resolveExpenseByCategory(ctx, params),
  ),
  define(
    "expense-register",
    ["expenses:read"],
    z.object({
      from: CivilDateParam,
      to: CivilDateParam,
      categoryId: UuidParam.optional(),
    }),
    (ctx, params) => resolveExpenseRegister(ctx, params),
  ),
  define(
    "salary-register",
    ["teachers:read", "expenses:read"],
    z.object({ month: MonthParam }),
    (ctx, params) => resolveSalaryRegister(ctx, params),
  ),
  define(
    "revenue-trend",
    ["reports:read"],
    z.object({ endMonth: MonthParam }),
    (ctx, params) => resolveRevenueTrend(ctx, params),
  ),
  define(
    "profit-loss",
    ["reports:read"],
    z.object({ fromMonth: MonthParam, toMonth: MonthParam }),
    (ctx, params) => resolveProfitLoss(ctx, params),
  ),

  // ---- Academics ----------------------------------------------------------
  define(
    "timetable-section",
    ["classes:read"],
    z.object({ sectionId: UuidParam, batchId: UuidParam }),
    (ctx, params) => resolveTimetableSection(ctx, params),
  ),
  define(
    "timetable-teacher",
    ["classes:read"],
    z.object({ teacherId: UuidParam, batchId: UuidParam }),
    (ctx, params) => resolveTimetableTeacher(ctx, params),
  ),
  define(
    "capacity-utilization",
    ["classes:read"],
    z.object({ batchId: UuidParam }),
    (ctx, params) => resolveCapacityUtilization(ctx, params),
  ),
  define(
    "subject-allocations",
    ["subjects:read"],
    z.object({ batchId: UuidParam }),
    (ctx, params) => resolveSubjectAllocations(ctx, params),
  ),
  define(
    "test-results",
    ["marks:read"],
    z.object({ testId: UuidParam }),
    (ctx, params) => resolveTestResults(ctx, params),
  ),
  define(
    "session-gazette",
    ["marks:read"],
    z.object({
      sessionId: UuidParam,
      classId: UuidParam,
      sectionId: UuidParam.optional(),
    }),
    (ctx, params) => resolveSessionGazette(ctx, params),
  ),
  define(
    "top-students",
    ["marks:read"],
    z.object({
      sessionId: UuidParam,
      limit: z.coerce.number().int().min(1).max(100).default(10),
    }),
    (ctx, params) => resolveTopStudents(ctx, params),
  ),
  define(
    "report-cards",
    ["marks:read"],
    z.object({
      sessionId: UuidParam,
      classId: UuidParam,
      sectionId: UuidParam,
    }),
    (ctx, params) => resolveReportCards(ctx, params),
  ),
];

const DEFINITIONS_BY_KEY = new Map(
  REPORT_DEFINITIONS.map((definition) => [definition.meta.key, definition]),
);

export function getReportDefinition(key: string): ReportDefinition | undefined {
  return DEFINITIONS_BY_KEY.get(key);
}
