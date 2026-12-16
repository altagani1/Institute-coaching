import "server-only";

import { attendancePercentage } from "@/lib/attendance";
import {
  addDaysCivil,
  asCivilDate,
  monthRange,
  toCivilDate,
  type CivilDate,
} from "@/lib/dates";
import { paisaToNumber } from "@/lib/money";
import { withTenantReadTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  civilToDbDate,
  dbDateToCivil,
  SYSTEM_ACTOR_ID,
} from "@/server/services/fees/billing-shared";
import {
  matchBirthdayWindow,
  type AnnouncementItem,
  type AttendanceTodaySummary,
  type BirthdayItem,
  type CollectionPoint,
  type CountStat,
  type ExpenseSlice,
  type HeldPaymentsStat,
  type MoneyStat,
  type MonthKey,
  type PendingFeesStat,
  type TeacherGroupRef,
} from "@/features/dashboard/schemas";

/**
 * Dashboard read model (07 §6.3) — the RAW halves of every `'use cache'`
 * widget fn in `features/dashboard/queries.ts`, kept in the services layer
 * (DAL-free, request-context-free) so the integration rig can exercise the
 * EXACT production queries against a seeded database, the same way the
 * billing services are tested.
 *
 * Every function takes `(instituteId, serializable args)` — the queries
 * layer resolves the session/timezone OUTSIDE its cached scopes and passes
 * values in. Reads run under a synthetic admin-role tenant context (the
 * `jobTenantContext` convention; RLS tenancy fully applies via the GUCs) —
 * per-role widget AUTHORIZATION happens in the RSC shell (grid.ts), and
 * teacher-scoped variants receive their group predicate as an argument.
 */

function dashboardReadContext(instituteId: string): TenantContext {
  return {
    instituteId,
    userId: SYSTEM_ACTOR_ID,
    role: "admin",
    requestId: "dashboard-read",
  };
}

/**
 * Every dashboard read is one SHORT read-only transaction per widget (the
 * first-login burst budget, 11 §3) with P2028 tail insurance — safe because
 * nothing here writes.
 */
function withDashboardRead<T>(
  instituteId: string,
  fn: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  return withTenantReadTransaction(dashboardReadContext(instituteId), fn);
}

/** First civil day of a `'YYYY-MM'` key. */
function monthStart(monthKey: MonthKey): CivilDate {
  return asCivilDate(`${monthKey}-01`);
}

/**
 * Widened UTC instant range for a civil-month window: ±1 day covers every
 * IANA offset, then rows are filtered precisely by their civil day in the
 * institute timezone (ADR-8 — month boundaries are institute-local).
 */
function widenedRange(
  startCivil: CivilDate,
  endCivil: CivilDate,
): { gte: Date; lt: Date } {
  return {
    gte: new Date(`${addDaysCivil(startCivil, -1)}T00:00:00.000Z`),
    lt: new Date(`${addDaysCivil(endCivil, 2)}T00:00:00.000Z`),
  };
}

/* -------------------------------------------------------------------------- *
 * Settings
 * -------------------------------------------------------------------------- */

export async function readInstituteTimezone(
  instituteId: string,
): Promise<string> {
  return withDashboardRead(instituteId, async (tx) => {
    const settings = await tx.instituteSettings.findFirst({
      select: { timezone: true },
    });
    return settings?.timezone ?? "Asia/Karachi";
  });
}

/* -------------------------------------------------------------------------- *
 * #1 Total students — active enrollments, batch-aware (07 §6.3 #1)
 * -------------------------------------------------------------------------- */

/** Distinct students holding an active enrollment in an ACTIVE batch. */
export async function readStudentCount(instituteId: string): Promise<CountStat> {
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.enrollment.findMany({
      where: { status: "active", batch: { status: "active", deletedAt: null } },
      select: { studentId: true },
      distinct: ["studentId"],
    });
    return { value: rows.length };
  });
}

/** Teacher variant: own groups only (grid row 1 "(own)" scope). */
export async function readOwnStudentCount(
  instituteId: string,
  groups: TeacherGroupRef[],
): Promise<CountStat> {
  if (groups.length === 0) return { value: 0 };
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.enrollment.findMany({
      where: { status: "active", OR: groups.map((g) => ({ ...g })) },
      select: { studentId: true },
      distinct: ["studentId"],
    });
    return { value: rows.length };
  });
}

/* -------------------------------------------------------------------------- *
 * #2 Active teachers (07 §6.3 #2)
 * -------------------------------------------------------------------------- */

export async function readTeacherCount(instituteId: string): Promise<CountStat> {
  return withDashboardRead(instituteId, async (tx) => {
    const value = await tx.teacher.count({
      where: { employmentStatus: "active" },
    });
    return { value };
  });
}

/* -------------------------------------------------------------------------- *
 * #3/#6 Collections — confirmed payments only (07 §6.5)
 * -------------------------------------------------------------------------- */

/**
 * Σ confirmed `fee_payments.amount_paisa` whose `collected_at` falls in each
 * civil month (institute tz) — current + previous in ONE query in ONE
 * transaction (the #3 widget shows the MoM pair; two separate transactions
 * per widget doubled the first-login stampede, 11 §3). Held/voided are NEVER
 * income (07 §6.5).
 */
export async function readMonthlyCollectionPair(
  instituteId: string,
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
  timezone: string,
): Promise<MoneyStat> {
  const current = monthRange(monthStart(monthKey));
  const previous = monthRange(monthStart(prevMonthKey));
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.feePayment.findMany({
      where: {
        status: "confirmed",
        OR: [
          { collectedAt: widenedRange(current.start, current.end) },
          { collectedAt: widenedRange(previous.start, previous.end) },
        ],
      },
      select: { amountPaisa: true, collectedAt: true },
    });
    let currentTotal = 0n;
    let previousTotal = 0n;
    for (const row of rows) {
      const month = toCivilDate(row.collectedAt, timezone).slice(0, 7);
      if (month === monthKey) currentTotal += row.amountPaisa;
      else if (month === prevMonthKey) previousTotal += row.amountPaisa;
    }
    return {
      paisa: paisaToNumber(currentTotal),
      previousPaisa: paisaToNumber(previousTotal),
    };
  });
}

export async function readCollectionTrend(
  instituteId: string,
  months: MonthKey[],
  timezone: string,
): Promise<CollectionPoint[]> {
  if (months.length === 0) return [];
  const first = months[0];
  const last = months[months.length - 1];
  if (first === undefined || last === undefined) return [];
  const { start } = monthRange(monthStart(first));
  const { end } = monthRange(monthStart(last));
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.feePayment.findMany({
      where: { status: "confirmed", collectedAt: widenedRange(start, end) },
      select: { amountPaisa: true, collectedAt: true },
    });
    const byMonth = new Map<MonthKey, bigint>(months.map((m) => [m, 0n]));
    for (const row of rows) {
      const month = toCivilDate(row.collectedAt, timezone).slice(0, 7);
      const bucket = byMonth.get(month);
      if (bucket !== undefined) byMonth.set(month, bucket + row.amountPaisa);
    }
    return months.map((month) => ({
      month,
      collectedPaisa: paisaToNumber(byMonth.get(month) ?? 0n),
    }));
  });
}

/* -------------------------------------------------------------------------- *
 * #4/#7 Expenses
 * -------------------------------------------------------------------------- */

/**
 * Σ non-voided vouchers per month — current + previous in ONE query in ONE
 * transaction (same stampede-budget rule as the collection pair).
 * `expense_date` is a plain civil DATE, so the filters are exact — no
 * timezone widening needed. Recorded + approved both count (the /expenses
 * monthly cards use the same rule).
 */
export async function readMonthlyExpensesPair(
  instituteId: string,
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
): Promise<MoneyStat> {
  const current = monthRange(monthStart(monthKey));
  const previous = monthRange(monthStart(prevMonthKey));
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.expenseVoucher.findMany({
      where: {
        status: { not: "voided" },
        OR: [
          {
            expenseDate: {
              gte: civilToDbDate(current.start),
              lte: civilToDbDate(current.end),
            },
          },
          {
            expenseDate: {
              gte: civilToDbDate(previous.start),
              lte: civilToDbDate(previous.end),
            },
          },
        ],
      },
      select: { amountPaisa: true, expenseDate: true },
    });
    let currentTotal = 0n;
    let previousTotal = 0n;
    for (const row of rows) {
      const month = dbDateToCivil(row.expenseDate).slice(0, 7);
      if (month === monthKey) currentTotal += row.amountPaisa;
      else if (month === prevMonthKey) previousTotal += row.amountPaisa;
    }
    return {
      paisa: paisaToNumber(currentTotal),
      previousPaisa: paisaToNumber(previousTotal),
    };
  });
}

export async function readExpenseBreakdown(
  instituteId: string,
  monthKey: MonthKey,
): Promise<ExpenseSlice[]> {
  const { start, end } = monthRange(monthStart(monthKey));
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.expenseVoucher.findMany({
      where: {
        status: { not: "voided" },
        expenseDate: { gte: civilToDbDate(start), lte: civilToDbDate(end) },
      },
      select: {
        amountPaisa: true,
        categoryId: true,
        category: { select: { name: true } },
      },
    });
    const slices = new Map<string, { category: string; total: bigint }>();
    for (const row of rows) {
      const slice = slices.get(row.categoryId) ?? {
        category: row.category.name,
        total: 0n,
      };
      slice.total += row.amountPaisa;
      slices.set(row.categoryId, slice);
    }
    return [...slices.entries()]
      .map(([categoryId, slice]) => ({
        categoryId,
        category: slice.category,
        amountPaisa: paisaToNumber(slice.total),
      }))
      .sort((a, b) => b.amountPaisa - a.amountPaisa);
  });
}

/* -------------------------------------------------------------------------- *
 * #5 Pending fees — open invoice remainders (07 §6.3 #5, 02 §6.6)
 * -------------------------------------------------------------------------- */

export async function readPendingFees(
  instituteId: string,
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
): Promise<PendingFeesStat> {
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.feeInvoice.findMany({
      where: { status: { in: ["issued", "partially_paid"] } },
      select: { netPaisa: true, paidPaisa: true, period: true },
    });
    let outstanding = 0n;
    let currentMonth = 0n;
    let previousMonth = 0n;
    for (const row of rows) {
      const remainder = row.netPaisa - row.paidPaisa;
      if (remainder <= 0n) continue;
      outstanding += remainder;
      const periodMonth =
        row.period === null ? null : dbDateToCivil(row.period).slice(0, 7);
      if (periodMonth === monthKey) currentMonth += remainder;
      else if (periodMonth === prevMonthKey) previousMonth += remainder;
    }
    return {
      outstandingPaisa: paisaToNumber(outstanding),
      openInvoices: rows.length,
      currentMonthOutstandingPaisa: paisaToNumber(currentMonth),
      previousMonthOutstandingPaisa: paisaToNumber(previousMonth),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * #8 Today's attendance (07 §6.3 #8; formula 07 §5.7 via lib/attendance)
 * -------------------------------------------------------------------------- */

/**
 * Rollup of today's STUDENT sheets (teacher variant: own triples only).
 * Exception-based model: entries exist only for deviations (plus explicit
 * `present` overrides), so `present = roster − non-present entries` per
 * sheet; the roster is the sheet's `roster_count` snapshot, falling back to
 * the active-on-date enrollment count of its (class, section, batch).
 * No sheets today ⇒ `percentage: null` — "no sheet ⇒ no data" (07 §5.7).
 */
export async function readAttendanceToday(
  instituteId: string,
  date: CivilDate,
  groups: TeacherGroupRef[] | null,
): Promise<AttendanceTodaySummary> {
  const empty: AttendanceTodaySummary = {
    sheetsMarked: 0,
    roster: 0,
    present: 0,
    absent: 0,
    late: 0,
    leave: 0,
    halfDay: 0,
    percentage: null,
  };
  if (groups !== null && groups.length === 0) return empty;
  const dbDate = civilToDbDate(date);
  return withDashboardRead(instituteId, async (tx) => {
    const sheets = await tx.attendanceSheet.findMany({
      where: {
        sheetType: "student",
        attendanceDate: dbDate,
        ...(groups === null ? {} : { OR: groups.map((g) => ({ ...g })) }),
      },
      select: {
        id: true,
        classId: true,
        sectionId: true,
        batchId: true,
        rosterCount: true,
      },
    });
    if (sheets.length === 0) return empty;

    const entries = await tx.attendanceEntry.findMany({
      where: {
        sheetId: { in: sheets.map((s) => s.id) },
        studentId: { not: null },
      },
      select: { sheetId: true, status: true },
    });
    const exceptionsBySheet = new Map<
      string,
      { absent: number; late: number; leave: number; halfDay: number }
    >();
    const counts = { absent: 0, late: 0, leave: 0, halfDay: 0 };
    for (const entry of entries) {
      const sheet =
        exceptionsBySheet.get(entry.sheetId) ??
        (() => {
          const fresh = { absent: 0, late: 0, leave: 0, halfDay: 0 };
          exceptionsBySheet.set(entry.sheetId, fresh);
          return fresh;
        })();
      // `present` rows are explicit corrections back to present — not
      // deviations (lib/attendance exception model).
      if (entry.status === "absent") sheet.absent += 1;
      else if (entry.status === "late") sheet.late += 1;
      else if (entry.status === "leave") sheet.leave += 1;
      else if (entry.status === "half_day") sheet.halfDay += 1;
    }

    let roster = 0;
    let present = 0;
    for (const sheet of sheets) {
      let sheetRoster = sheet.rosterCount ?? null;
      if (
        sheetRoster === null &&
        sheet.classId !== null &&
        sheet.sectionId !== null &&
        sheet.batchId !== null
      ) {
        // Active-on-date rule (07 §5.3): enrolled_on <= d AND
        // (ended_on >= d OR (no end date AND still active)).
        sheetRoster = await tx.enrollment.count({
          where: {
            classId: sheet.classId,
            sectionId: sheet.sectionId,
            batchId: sheet.batchId,
            enrolledOn: { lte: dbDate },
            OR: [{ endedOn: null, status: "active" }, { endedOn: { gte: dbDate } }],
          },
        });
      }
      const exceptions = exceptionsBySheet.get(sheet.id) ?? {
        absent: 0,
        late: 0,
        leave: 0,
        halfDay: 0,
      };
      const deviations =
        exceptions.absent + exceptions.late + exceptions.leave + exceptions.halfDay;
      const total = sheetRoster ?? deviations;
      roster += total;
      present += Math.max(total - deviations, 0);
      counts.absent += exceptions.absent;
      counts.late += exceptions.late;
      counts.leave += exceptions.leave;
      counts.halfDay += exceptions.halfDay;
    }

    return {
      sheetsMarked: sheets.length,
      roster,
      present,
      absent: counts.absent,
      late: counts.late,
      leave: counts.leave,
      halfDay: counts.halfDay,
      percentage: attendancePercentage({
        present,
        absent: counts.absent,
        late: counts.late,
        leave: counts.leave,
        half_day: counts.halfDay,
      }),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * #9 Held payments (07 §6.5 — the admin resolution-queue entry point)
 * -------------------------------------------------------------------------- */

export async function readHeldCount(
  instituteId: string,
): Promise<HeldPaymentsStat> {
  return withDashboardRead(instituteId, async (tx) => {
    const count = await tx.feePayment.count({ where: { status: "held" } });
    return { count };
  });
}

/* -------------------------------------------------------------------------- *
 * #10 Upcoming birthdays — 7-day month/day window (07 §6.3 #10)
 * -------------------------------------------------------------------------- */

/**
 * Month/day window `[today, today+6]` over active students' `date_of_birth`
 * (plain DATE, ADR-8). Feb-29 birthdays surface on Feb-28 in non-leap years
 * (07 §3.7). Small n by design — bounded window, active students only.
 */
export async function readBirthdays(
  instituteId: string,
  today: CivilDate,
): Promise<BirthdayItem[]> {
  return withDashboardRead(instituteId, async (tx) => {
    const students = await tx.student.findMany({
      where: { status: "active", dateOfBirth: { not: null } },
      select: { id: true, fullName: true, dateOfBirth: true },
    });
    return matchBirthdayWindow(
      students.flatMap((s) =>
        s.dateOfBirth === null
          ? []
          : [
              {
                studentId: s.id,
                name: s.fullName,
                dateOfBirth: dbDateToCivil(s.dateOfBirth),
              },
            ],
      ),
      today,
    );
  });
}

/* -------------------------------------------------------------------------- *
 * #11 Recent announcements — 5 latest published (07 §6.3 #11, 08 §3)
 * -------------------------------------------------------------------------- */

export async function readRecentAnnouncements(
  instituteId: string,
  now: Date = new Date(),
): Promise<AnnouncementItem[]> {
  return withDashboardRead(instituteId, async (tx) => {
    const rows = await tx.announcement.findMany({
      where: {
        status: "published",
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ publishAt: "desc" }, { createdAt: "desc" }],
      take: 5,
      select: { id: true, title: true, publishAt: true },
    });
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      publishedAt: row.publishAt?.toISOString() ?? null,
    }));
  });
}
