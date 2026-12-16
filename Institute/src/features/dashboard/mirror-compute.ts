import {
  attendancePercentage,
  isEnrollmentActiveOn,
  type EnrollmentLike,
} from "@/lib/attendance";
import { addDaysCivil, monthRange, toCivilDate, type CivilDate } from "@/lib/dates";
import { paisaToNumber, type Paisa } from "@/lib/money";
import type { MirrorRow } from "@/offline/db";
import { matchBirthdayWindow } from "@/features/dashboard/schemas";
import type {
  AnnouncementItem,
  AttendanceTodaySummary,
  BirthdayItem,
  CollectionPoint,
  CountStat,
  ExpenseSlice,
  MonthKey,
  PendingFeesStat,
  TeacherGroupRef,
} from "@/features/dashboard/types";

/**
 * Dexie-mirror recompute for every dashboard widget (07 §6.2 (b)): when the
 * device is offline (or holds unsynced local writes) the client boundary
 * recomputes the SAME DTO shapes from mirror rows and shows the "as of last
 * sync" badge. Pure functions — no Dexie, no React — so the unit suite can
 * prove number-parity against the server queries on shared fixtures.
 *
 * All widgets are month/window-bounded by design (07 §6.5) so these scans
 * stay cheap on low-end reception PCs. Optimistic `_pending` rows count —
 * the mirror is this device's best truth, including its own queued work.
 */

/* -------------------------------------------------------------------------- *
 * Month-key derivation — shared by queries.ts (server ctx) and the offline
 * dashboard view (client ctx), so both compute identical windows.
 * -------------------------------------------------------------------------- */

/** `'YYYY-MM'` of a civil date. */
export function monthKeyOfCivil(civilDate: CivilDate): MonthKey {
  return civilDate.slice(0, 7);
}

export function previousMonthKey(civilDate: CivilDate): MonthKey {
  const firstOfMonth = monthRange(civilDate).start;
  return monthKeyOfCivil(addDaysCivil(firstOfMonth, -1));
}

/** Ascending `count`-month window ending at `civilDate`'s month. */
export function trailingMonthKeys(civilDate: CivilDate, count: number): MonthKey[] {
  const keys: MonthKey[] = [];
  let cursor = civilDate;
  for (let i = 0; i < count; i += 1) {
    keys.unshift(monthKeyOfCivil(cursor));
    cursor = addDaysCivil(monthRange(cursor).start, -1);
  }
  return keys;
}

const text = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** Loose mirror value → civil `YYYY-MM-DD` (pull serializes dates as ISO). */
const civil = (value: unknown): string => text(value).slice(0, 10);

const live = (rows: readonly MirrorRow[]): MirrorRow[] =>
  rows.filter((row) => row.deleted_at == null);

/** Mirror paisa values arrive as decimal strings (or numbers pre-transport). */
function paisaOf(value: unknown): Paisa {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return 0n;
}

function monthOfInstant(value: unknown, timezone: string): MonthKey | null {
  const iso = text(value);
  if (iso === "") return null;
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return null;
  return toCivilDate(instant, timezone).slice(0, 7);
}

/* -------------------------------------------------------------------------- *
 * #1 Students — distinct active enrollments, batch-aware
 * -------------------------------------------------------------------------- */

export function computeStudentCount(
  enrollments: readonly MirrorRow[],
  batches: readonly MirrorRow[],
  groups?: readonly TeacherGroupRef[],
): CountStat {
  const activeBatches = new Set(
    live(batches)
      .filter((row) => text(row["status"]) === "active")
      .map((row) => row.id),
  );
  const students = new Set<string>();
  for (const row of live(enrollments)) {
    if (text(row["status"]) !== "active") continue;
    if (groups === undefined) {
      // Batch-aware total: only enrollments in an active batch count. A
      // batch row missing from the mirror is treated as active (R bucket
      // lag must under-hide, never under-count silently to zero).
      const batchId = text(row["batch_id"]);
      if (activeBatches.size > 0 && batchId !== "" && !activeBatches.has(batchId)) {
        continue;
      }
    } else if (
      !groups.some(
        (g) =>
          g.classId === text(row["class_id"]) &&
          g.sectionId === text(row["section_id"]) &&
          g.batchId === text(row["batch_id"]),
      )
    ) {
      continue;
    }
    students.add(text(row["student_id"]));
  }
  return { value: students.size };
}

/* -------------------------------------------------------------------------- *
 * #2 Teachers
 * -------------------------------------------------------------------------- */

export function computeTeacherCount(teachers: readonly MirrorRow[]): CountStat {
  return {
    value: live(teachers).filter(
      (row) => text(row["employment_status"]) === "active",
    ).length,
  };
}

/* -------------------------------------------------------------------------- *
 * #3/#6 Collections — confirmed payments only (held/voided are never income)
 * -------------------------------------------------------------------------- */

export function computeMonthlyCollection(
  payments: readonly MirrorRow[],
  monthKey: MonthKey,
  timezone: string,
): number {
  let total = 0n;
  for (const row of payments) {
    if (text(row["status"]) !== "confirmed") continue;
    if (monthOfInstant(row["collected_at"], timezone) !== monthKey) continue;
    total += paisaOf(row["amount_paisa"]);
  }
  return paisaToNumber(total);
}

export function computeCollectionTrend(
  payments: readonly MirrorRow[],
  months: readonly MonthKey[],
  timezone: string,
): CollectionPoint[] {
  const byMonth = new Map<MonthKey, bigint>(months.map((m) => [m, 0n]));
  for (const row of payments) {
    if (text(row["status"]) !== "confirmed") continue;
    const month = monthOfInstant(row["collected_at"], timezone);
    if (month === null) continue;
    const bucket = byMonth.get(month);
    if (bucket !== undefined) byMonth.set(month, bucket + paisaOf(row["amount_paisa"]));
  }
  return months.map((month) => ({
    month,
    collectedPaisa: paisaToNumber(byMonth.get(month) ?? 0n),
  }));
}

/* -------------------------------------------------------------------------- *
 * #5 Pending fees — Σ max(net − paid, 0) over open invoices (02 §6.6)
 * -------------------------------------------------------------------------- */

export function computePendingFees(
  invoices: readonly MirrorRow[],
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
): PendingFeesStat {
  let outstanding = 0n;
  let currentMonth = 0n;
  let previousMonth = 0n;
  let openInvoices = 0;
  for (const row of invoices) {
    const status = text(row["status"]);
    if (status !== "issued" && status !== "partially_paid") continue;
    openInvoices += 1;
    const remainder = paisaOf(row["net_paisa"]) - paisaOf(row["paid_paisa"]);
    if (remainder <= 0n) continue;
    outstanding += remainder;
    const periodMonth = civil(row["period"]).slice(0, 7);
    if (periodMonth === monthKey) currentMonth += remainder;
    else if (periodMonth === prevMonthKey) previousMonth += remainder;
  }
  return {
    outstandingPaisa: paisaToNumber(outstanding),
    openInvoices,
    currentMonthOutstandingPaisa: paisaToNumber(currentMonth),
    previousMonthOutstandingPaisa: paisaToNumber(previousMonth),
  };
}

/* -------------------------------------------------------------------------- *
 * #4/#7 Expenses
 * -------------------------------------------------------------------------- */

export function computeMonthlyExpenses(
  vouchers: readonly MirrorRow[],
  monthKey: MonthKey,
): number {
  let total = 0n;
  for (const row of vouchers) {
    if (text(row["status"]) === "voided") continue;
    if (!civil(row["expense_date"]).startsWith(monthKey)) continue;
    total += paisaOf(row["amount_paisa"]);
  }
  return paisaToNumber(total);
}

export function computeExpenseBreakdown(
  vouchers: readonly MirrorRow[],
  categories: readonly MirrorRow[],
  monthKey: MonthKey,
): ExpenseSlice[] {
  const nameById = new Map(
    live(categories).map((row) => [row.id, text(row["name"])]),
  );
  const totals = new Map<string, bigint>();
  for (const row of vouchers) {
    if (text(row["status"]) === "voided") continue;
    if (!civil(row["expense_date"]).startsWith(monthKey)) continue;
    const categoryId = text(row["category_id"]);
    totals.set(categoryId, (totals.get(categoryId) ?? 0n) + paisaOf(row["amount_paisa"]));
  }
  return [...totals.entries()]
    .map(([categoryId, total]) => ({
      categoryId,
      category: nameById.get(categoryId) ?? "Uncategorised",
      amountPaisa: paisaToNumber(total),
    }))
    .sort((a, b) => b.amountPaisa - a.amountPaisa);
}

/* -------------------------------------------------------------------------- *
 * #8 Today's attendance — same rule as the server read (queries.ts)
 * -------------------------------------------------------------------------- */

export function computeAttendanceToday(
  sheets: readonly MirrorRow[],
  entries: readonly MirrorRow[],
  enrollments: readonly MirrorRow[],
  date: CivilDate,
  groups?: readonly TeacherGroupRef[],
): AttendanceTodaySummary {
  const todaysSheets = live(sheets).filter(
    (row) =>
      text(row["sheet_type"]) === "student" &&
      civil(row["attendance_date"]) === date &&
      (groups === undefined ||
        groups.some(
          (g) =>
            g.classId === text(row["class_id"]) &&
            g.sectionId === text(row["section_id"]) &&
            g.batchId === text(row["batch_id"]),
        )),
  );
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
  if (todaysSheets.length === 0) return empty;

  const sheetIds = new Set(todaysSheets.map((row) => row.id));
  // One effective status per (sheet, student): the mirror upholds the unique
  // key, but an optimistic row can momentarily coexist with the canonical
  // one — a keyed map keeps the last write and never double-counts.
  const statusByKey = new Map<string, string>();
  for (const row of entries) {
    const sheetId = text(row["sheet_id"]);
    if (!sheetIds.has(sheetId)) continue;
    const studentId = text(row["student_id"]);
    if (studentId === "") continue;
    statusByKey.set(`${sheetId}|${studentId}`, text(row["status"]));
  }
  const exceptionsBySheet = new Map<
    string,
    { absent: number; late: number; leave: number; halfDay: number }
  >();
  for (const [key, status] of statusByKey) {
    const sheetId = key.slice(0, key.indexOf("|"));
    const sheet =
      exceptionsBySheet.get(sheetId) ??
      (() => {
        const fresh = { absent: 0, late: 0, leave: 0, halfDay: 0 };
        exceptionsBySheet.set(sheetId, fresh);
        return fresh;
      })();
    if (status === "absent") sheet.absent += 1;
    else if (status === "late") sheet.late += 1;
    else if (status === "leave") sheet.leave += 1;
    else if (status === "half_day") sheet.halfDay += 1;
  }

  const liveEnrollments = live(enrollments);
  let roster = 0;
  let present = 0;
  const counts = { absent: 0, late: 0, leave: 0, halfDay: 0 };
  for (const sheet of todaysSheets) {
    const rosterCount = sheet["roster_count"];
    let total =
      typeof rosterCount === "number" && rosterCount >= 0 ? rosterCount : null;
    if (total === null) {
      total = liveEnrollments.filter(
        (row) =>
          text(row["class_id"]) === text(sheet["class_id"]) &&
          text(row["section_id"]) === text(sheet["section_id"]) &&
          text(row["batch_id"]) === text(sheet["batch_id"]) &&
          isEnrollmentActiveOn(
            {
              status: text(row["status"]),
              enrolled_on: civil(row["enrolled_on"]),
              ended_on:
                civil(row["ended_on"]) === "" ? null : civil(row["ended_on"]),
            } satisfies EnrollmentLike,
            date,
          ),
      ).length;
    }
    const exceptions = exceptionsBySheet.get(sheet.id) ?? {
      absent: 0,
      late: 0,
      leave: 0,
      halfDay: 0,
    };
    const deviations =
      exceptions.absent + exceptions.late + exceptions.leave + exceptions.halfDay;
    const sheetTotal = Math.max(total, deviations);
    roster += sheetTotal;
    present += sheetTotal - deviations;
    counts.absent += exceptions.absent;
    counts.late += exceptions.late;
    counts.leave += exceptions.leave;
    counts.halfDay += exceptions.halfDay;
  }

  return {
    sheetsMarked: todaysSheets.length,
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
}

/* -------------------------------------------------------------------------- *
 * #9 Held payments
 * -------------------------------------------------------------------------- */

export function computeHeldCount(payments: readonly MirrorRow[]): number {
  return payments.filter((row) => text(row["status"]) === "held").length;
}

/* -------------------------------------------------------------------------- *
 * #10 Birthdays — pure month/day window rule shared via schemas.ts
 * -------------------------------------------------------------------------- */

export function computeBirthdays(
  students: readonly MirrorRow[],
  today: CivilDate,
): BirthdayItem[] {
  return matchBirthdayWindow(
    live(students)
      .filter((row) => text(row["status"]) === "active")
      .map((row) => ({
        studentId: row.id,
        name: text(row["full_name"]),
        dateOfBirth: civil(row["date_of_birth"]),
      })),
    today,
  );
}

/* -------------------------------------------------------------------------- *
 * #11 Recent announcements — 5 latest published, unexpired
 * -------------------------------------------------------------------------- */

export function computeAnnouncements(
  announcements: readonly MirrorRow[],
  nowIso: string,
): AnnouncementItem[] {
  return live(announcements)
    .filter((row) => {
      if (text(row["status"]) !== "published") return false;
      const expiresAt = text(row["expires_at"]);
      return expiresAt === "" || expiresAt > nowIso;
    })
    .map((row) => ({
      id: row.id,
      title: text(row["title"]),
      publishedAt: text(row["publish_at"]) === "" ? null : text(row["publish_at"]),
    }))
    .sort((a, b) =>
      (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""),
    )
    .slice(0, 5);
}
