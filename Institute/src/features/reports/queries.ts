import "server-only";

import { cacheLife, cacheTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { todayInZone, type CivilDate } from "@/lib/dates";
import { paisaToNumber } from "@/lib/money";
import type { Role } from "@/lib/permissions";
import { reportsForRole, type ReportMeta } from "@/lib/report-catalog";
import { buildTenantContext, ensurePermission } from "@/server/dal/context";
import { resolveTeacherScope } from "@/server/dal/teacher-scope";
import { withTenantTransaction } from "@/server/db/rls";
import { jobTenantContext } from "@/server/services/fees/billing-shared";
import { loadDefaulters } from "@/server/services/reports/fees";
import { loadMonthlyFinance } from "@/server/services/reports/finance";
import {
  groupLabel,
  monthKeysBetween,
  type MonthKey,
} from "@/server/services/reports/shared";

/**
 * Server queries for the /reports screens (feature-boundary file — the
 * module's only gateway to the server core, ADR-1).
 *
 * Caching stance (08 §7.2 strategies): the defaulters screen is strategy L
 * (live, uncached); the P&L screen is strategy S behind `'use cache'` +
 * `cacheLife('hours')` + the `reports:{iid}:profit-loss` tag (03 §4.2 row
 * "Report aggregates"), invalidated by the monthly-close job's
 * `revalidateTag`. Export FILE responses never come through here — the
 * Route Handlers stream uncached by design.
 */

/* -------------------------------------------------------------------------- *
 * Catalog screen
 * -------------------------------------------------------------------------- */

export interface PickerOption {
  value: string;
  label: string;
  /** For dependent filtering (sections by class, tests by session). */
  parentId?: string;
}

export interface ReportFormOptions {
  batches: PickerOption[];
  classes: PickerOption[];
  sections: PickerOption[];
  subjects: PickerOption[];
  teachers: PickerOption[];
  students: PickerOption[];
  testSessions: PickerOption[];
  tests: PickerOption[];
  expenseCategories: PickerOption[];
}

export interface ReportsScreenData {
  role: Role;
  reports: ReportMeta[];
  options: ReportFormOptions;
  /** Civil today (institute timezone) — default values for date fields. */
  today: CivilDate;
}

const STUDENT_OPTION_CAP = 1000;

export async function getReportsScreenData(): Promise<ReportsScreenData> {
  const ctx = await buildTenantContext();
  ensurePermission(ctx, "reports:read");

  const teacherScope =
    ctx.role === "teacher" ? await resolveTeacherScope(ctx) : null;
  const scopeGroups = teacherScope?.groups ?? null;

  return withTenantTransaction(ctx, async (tx) => {
    const settings = await tx.instituteSettings.findFirst({
      select: { timezone: true },
    });
    const today = todayInZone(settings?.timezone ?? "Asia/Karachi");

    const [batches, classes, sections, subjects, teachers, categories] =
      await Promise.all([
        tx.batch.findMany({
          select: { id: true, name: true, status: true },
          orderBy: [{ status: "asc" }, { name: "desc" }],
        }),
        tx.class.findMany({
          select: { id: true, name: true },
          orderBy: { levelOrder: "asc" },
        }),
        tx.section.findMany({
          select: {
            id: true,
            name: true,
            classId: true,
            class: { select: { name: true, levelOrder: true } },
          },
        }),
        tx.subject.findMany({
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
        tx.teacher.findMany({
          select: { id: true, fullName: true, userId: true },
          orderBy: { fullName: "asc" },
        }),
        tx.expenseCategory.findMany({
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
      ]);

    const scopedSectionIds =
      scopeGroups === null
        ? null
        : new Set(scopeGroups.map((group) => group.sectionId));

    const enrollments = await tx.enrollment.findMany({
      where: {
        status: "active",
        ...(scopeGroups === null
          ? {}
          : {
              OR: scopeGroups.map((group) => ({
                classId: group.classId,
                sectionId: group.sectionId,
                batchId: group.batchId,
              })),
            }),
      },
      select: {
        student: { select: { id: true, fullName: true, admissionNo: true } },
      },
      take: STUDENT_OPTION_CAP,
      orderBy: { student: { fullName: "asc" } },
    });

    const [testSessions, tests] = await Promise.all([
      tx.testSession.findMany({
        select: { id: true, name: true, startDate: true },
        orderBy: { startDate: "desc" },
        take: 50,
      }),
      tx.test.findMany({
        where:
          scopeGroups === null
            ? {}
            : {
                OR: scopeGroups.map((group) => ({
                  classId: group.classId,
                  batchId: group.batchId,
                })),
              },
        select: {
          id: true,
          testSession: { select: { name: true } },
          subject: { select: { name: true } },
          class: { select: { name: true } },
          section: { select: { name: true } },
        },
        orderBy: { testDate: "desc" },
        take: 300,
      }),
    ]);

    const options: ReportFormOptions = {
      batches: batches.map((batch) => ({
        value: batch.id,
        label:
          batch.status === "active" ? batch.name : `${batch.name} (closed)`,
      })),
      classes: classes.map((row) => ({ value: row.id, label: row.name })),
      sections: sections
        .filter(
          (section) =>
            scopedSectionIds === null || scopedSectionIds.has(section.id),
        )
        .sort(
          (a, b) =>
            a.class.levelOrder - b.class.levelOrder ||
            a.name.localeCompare(b.name),
        )
        .map((section) => ({
          value: section.id,
          label: groupLabel(section.class.name, section.name),
          parentId: section.classId,
        })),
      subjects: subjects.map((row) => ({ value: row.id, label: row.name })),
      teachers: teachers
        .filter(
          (teacher) => ctx.role !== "teacher" || teacher.userId === ctx.userId,
        )
        .map((teacher) => ({ value: teacher.id, label: teacher.fullName })),
      students: enrollments.map((enrollment) => ({
        value: enrollment.student.id,
        label:
          enrollment.student.admissionNo === null
            ? enrollment.student.fullName
            : `${enrollment.student.fullName} (${enrollment.student.admissionNo})`,
      })),
      testSessions: testSessions.map((session) => ({
        value: session.id,
        label: session.name,
      })),
      tests: tests.map((test) => ({
        value: test.id,
        label: `${test.testSession.name} · ${test.subject.name} · ${groupLabel(
          test.class.name,
          test.section?.name,
        )}`,
      })),
      expenseCategories: categories.map((row) => ({
        value: row.id,
        label: row.name,
      })),
    };

    return {
      role: ctx.role,
      reports: reportsForRole(ctx.role),
      options,
      today,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Defaulters screen (strategy L — live)
 * -------------------------------------------------------------------------- */

export interface DefaulterViewRow {
  studentId: string;
  admissionNo: string;
  studentName: string;
  group: string;
  invoiceCount: number;
  bucket30: number;
  bucket60: number;
  bucket90: number;
  bucket90Plus: number;
  totalDue: number;
  oldestDueDate: string | null;
  lastFollowUp: string | null;
}

export interface DefaultersScreenData {
  asOf: CivilDate;
  rows: DefaulterViewRow[];
}

export async function getDefaultersScreenData(): Promise<DefaultersScreenData> {
  const ctx = await buildTenantContext();
  ensurePermission(ctx, "reports:read");
  ensurePermission(ctx, "fees:read");

  const settings = await withTenantTransaction(ctx, (tx) =>
    tx.instituteSettings.findFirst({ select: { timezone: true } }),
  );
  const asOf = todayInZone(settings?.timezone ?? "Asia/Karachi");
  const defaulters = await loadDefaulters(ctx, {}, asOf);

  return {
    asOf,
    rows: defaulters.map((row) => ({
      studentId: row.studentId,
      admissionNo: row.admissionNo,
      studentName: row.studentName,
      group: row.group,
      invoiceCount: row.invoiceCount,
      bucket30: paisaToNumber(row.bucket30Paisa),
      bucket60: paisaToNumber(row.bucket60Paisa),
      bucket90: paisaToNumber(row.bucket90Paisa),
      bucket90Plus: paisaToNumber(row.bucket90PlusPaisa),
      totalDue: paisaToNumber(row.totalDuePaisa),
      oldestDueDate: row.oldestDueDate,
      lastFollowUp: row.lastFollowUp,
    })),
  };
}

/* -------------------------------------------------------------------------- *
 * Profit & loss screen (strategy S — cached hours, reports:{iid}:profit-loss)
 * -------------------------------------------------------------------------- */

export interface MonthFinanceView {
  month: MonthKey;
  billed: number;
  collected: number;
  outstanding: number;
  expenses: number;
  net: number;
  byCategory: Record<string, number>;
  provisional: boolean;
}

async function getMonthlyFinanceCached(
  instituteId: string,
  fromMonth: MonthKey,
  toMonth: MonthKey,
): Promise<MonthFinanceView[]> {
  "use cache";
  cacheLife("hours");
  cacheTag(
    cacheTagFor("reports", instituteId, "profit-loss"),
    // Coarse source tags the existing writers already invalidate.
    cacheTagFor("fees", instituteId, "summary"),
    cacheTagFor("expenses", instituteId),
  );
  const months = monthKeysBetween(fromMonth, toMonth);
  const finance = await loadMonthlyFinance(
    jobTenantContext(instituteId, "reports-profit-loss"),
    months,
  );
  return finance.map((month) => ({
    month: month.month,
    billed: paisaToNumber(month.billedPaisa),
    collected: paisaToNumber(month.collectedPaisa),
    outstanding: paisaToNumber(month.outstandingPaisa),
    expenses: paisaToNumber(month.expensePaisa),
    net: paisaToNumber(month.netPaisa),
    byCategory: Object.fromEntries(
      Object.entries(month.expenseByCategory).map(([name, amount]) => [
        name,
        paisaToNumber(amount),
      ]),
    ),
    provisional: month.provisional,
  }));
}

export interface ProfitLossScreenData {
  fromMonth: MonthKey;
  toMonth: MonthKey;
  months: MonthFinanceView[];
}

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Default window: the 6 months ending at the current institute month. */
export async function getProfitLossScreenData(range?: {
  from?: string | undefined;
  to?: string | undefined;
}): Promise<ProfitLossScreenData> {
  const ctx = await buildTenantContext();
  ensurePermission(ctx, "reports:read");
  ensurePermission(ctx, "fees:read");
  ensurePermission(ctx, "expenses:read");

  const settings = await withTenantTransaction(ctx, (tx) =>
    tx.instituteSettings.findFirst({ select: { timezone: true } }),
  );
  const today = todayInZone(settings?.timezone ?? "Asia/Karachi");
  const currentMonth = today.slice(0, 7);

  const toMonth =
    range?.to !== undefined && MONTH_KEY.test(range.to)
      ? range.to
      : currentMonth;
  let fromMonth =
    range?.from !== undefined && MONTH_KEY.test(range.from)
      ? range.from
      : defaultFromMonth(toMonth);
  if (fromMonth > toMonth) fromMonth = toMonth;

  const months = await getMonthlyFinanceCached(
    ctx.instituteId,
    fromMonth,
    toMonth,
  );
  return { fromMonth, toMonth, months };
}

function defaultFromMonth(toMonth: MonthKey): MonthKey {
  // 5 months before `toMonth` (6-month window), pure month arithmetic.
  const year = Number(toMonth.slice(0, 4));
  const month = Number(toMonth.slice(5, 7));
  const total = year * 12 + (month - 1) - 5;
  const fromYear = Math.floor(total / 12);
  const fromMonthIndex = total % 12;
  return `${String(fromYear).padStart(4, "0")}-${String(fromMonthIndex + 1).padStart(2, "0")}`;
}
