import { addDaysCivil, isValidCivilDate, type CivilDate } from "@/lib/dates";

/**
 * Dashboard module contract (07 §6, 06 §8.1) — "one schema, two parses"
 * placement: these DTO shapes (plus the pure birthday-window rule) are
 * consumed by BOTH sides of the boundary — the server read model
 * (`src/server/services/dashboard/read.ts`) and the client mirror recompute
 * (mirror-compute.ts) — so, like the fees receipt contract, they live in the
 * module's schemas file, which the server layer is sanctioned to import.
 *
 * Everything here is JSON-serializable by construction: paisa aggregates are
 * `number` (safe-integer-asserted via `paisaToNumber`, ADR-7), calendar days
 * are civil `'YYYY-MM-DD'` strings (ADR-8), months are `'YYYY-MM'` keys
 * computed in the institute timezone.
 */

/** `'YYYY-MM'` in the institute's timezone. */
export type MonthKey = string;

/** A teacher's assigned (class, section, batch) triple (ADR-5 own-scope). */
export interface TeacherGroupRef {
  classId: string;
  sectionId: string;
  batchId: string;
}

export interface CountStat {
  value: number;
}

/** Money stat card with a month-over-month comparison (07 §6.3 #3–#5). */
export interface MoneyStat {
  /** Current-month aggregate, integer paisa as number. */
  paisa: number;
  /** Previous-month aggregate for the MoM delta; null = not computable. */
  previousPaisa: number | null;
}

export interface PendingFeesStat {
  /** Total outstanding = Σ max(net − paid, 0) over open invoices (02 §6.6). */
  outstandingPaisa: number;
  /** Open (issued / partially_paid) invoice count. */
  openInvoices: number;
  /**
   * MoM slice: outstanding on invoices whose billing `period` falls in the
   * current vs previous month (outstanding itself is point-in-time, so the
   * honest delta compares the two billing cohorts, not history).
   */
  currentMonthOutstandingPaisa: number;
  previousMonthOutstandingPaisa: number;
}

/** One bar of the 6-month collection trend (07 §6.3 #6). */
export interface CollectionPoint {
  month: MonthKey;
  collectedPaisa: number;
}

/** One slice of the current-month expense donut (07 §6.3 #7). */
export interface ExpenseSlice {
  categoryId: string;
  category: string;
  amountPaisa: number;
}

/** Today's attendance rollup (07 §6.3 #8; % formula from lib/attendance). */
export interface AttendanceTodaySummary {
  /** Student sheets marked today (in scope). */
  sheetsMarked: number;
  /** Combined roster across marked sheets. */
  roster: number;
  present: number;
  absent: number;
  late: number;
  leave: number;
  halfDay: number;
  /** Binding formula (07 §5.7); null when no sheet exists today. */
  percentage: number | null;
}

export interface BirthdayItem {
  studentId: string;
  name: string;
  /** The civil day inside the 7-day window the birthday falls on. */
  day: string;
  /** Original date of birth (civil). */
  dateOfBirth: string;
}

export interface AnnouncementItem {
  id: string;
  title: string;
  /** ISO instant; null for legacy rows published without a timestamp. */
  publishedAt: string | null;
}

export interface HeldPaymentsStat {
  count: number;
}

/**
 * Pure month/day window rule for widget #10 — `[today, today+6]` matched on
 * month/day; Feb-29 birthdays surface on Feb-28 in non-leap years (07 §3.7).
 * Shared verbatim by the server read and the mirror recompute so both paths
 * agree by construction.
 */
export function matchBirthdayWindow(
  students: readonly { studentId: string; name: string; dateOfBirth: string }[],
  today: CivilDate,
): BirthdayItem[] {
  const dayByMonthDay = new Map<string, CivilDate>();
  for (let i = 0; i < 7; i += 1) {
    const day = addDaysCivil(today, i);
    const monthDay = day.slice(5);
    if (!dayByMonthDay.has(monthDay)) dayByMonthDay.set(monthDay, day);
    if (
      monthDay === "02-28" &&
      !isValidCivilDate(`${day.slice(0, 4)}-02-29`) &&
      !dayByMonthDay.has("02-29")
    ) {
      dayByMonthDay.set("02-29", day);
    }
  }
  const items: BirthdayItem[] = [];
  for (const student of students) {
    if (!isValidCivilDate(student.dateOfBirth)) continue;
    const day = dayByMonthDay.get(student.dateOfBirth.slice(5));
    if (day === undefined) continue;
    items.push({ ...student, day });
  }
  return items.sort((a, b) =>
    a.day === b.day ? a.name.localeCompare(b.name) : a.day < b.day ? -1 : 1,
  );
}
