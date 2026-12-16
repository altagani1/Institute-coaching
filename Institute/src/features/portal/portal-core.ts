import type { CivilDate } from "@/lib/dates";
import type { MirrorRow } from "@/offline/db";

/**
 * Portal composition core (07 §7) — PURE derivations over mirror rows.
 *
 * The portal owns no tables and no new endpoints: every screen is a
 * composition of other modules' mirror data pre-bound to the signed-in
 * teacher. These helpers are where that "(own)" scoping actually happens on
 * the client — each one takes the raw rows plus the teacher/user identity
 * and returns ONLY the teacher's slice, so the scope rule is unit-testable
 * without Dexie (the teacher pull bucket already excludes foreign rows on a
 * teacher device, but shared/admin devices carry wider mirrors — the filter
 * here is what keeps the portal self-scoped everywhere). The server remains
 * the authority: every mutation and export re-checks scope on its own.
 */

export function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function isLive(row: MirrorRow): boolean {
  return row.deleted_at == null;
}

/* -------------------------------------------------------------------------- *
 * Own teacher row
 * -------------------------------------------------------------------------- */

/** The signed-in user's teacher row (`teachers.user_id` link), or null. */
export function ownTeacherRow(
  teachers: readonly MirrorRow[],
  userId: string,
): MirrorRow | null {
  return (
    teachers.find((row) => isLive(row) && row["user_id"] === userId) ?? null
  );
}

/* -------------------------------------------------------------------------- *
 * Assigned groups (the teacher's scope)
 * -------------------------------------------------------------------------- */

export interface TeacherGroup {
  /** `${classId}:${sectionId}:${batchId}` — matches the attendance module's
   * `groupKey` URL grammar so portal deep links prefilter the register. */
  key: string;
  classId: string;
  sectionId: string;
  batchId: string;
  /** Distinct subjects the teacher teaches in this group. */
  subjectIds: string[];
}

/** Must stay in sync with `features/attendance/hooks.ts` `groupKey`. */
export function portalGroupKey(
  classId: string,
  sectionId: string,
  batchId: string,
): string {
  return `${classId}:${sectionId}:${batchId}`;
}

/**
 * Distinct (class, section, batch) triples from the teacher's LIVE
 * assignments — rows belonging to other teachers never pass. This is the
 * scope every other portal derivation builds on.
 */
export function deriveTeacherGroups(
  assignments: readonly MirrorRow[],
  teacherId: string,
): TeacherGroup[] {
  const groups = new Map<string, TeacherGroup>();
  for (const row of assignments) {
    if (!isLive(row)) continue;
    if (row["teacher_id"] !== teacherId) continue;
    const classId = textOf(row["class_id"]);
    const sectionId = textOf(row["section_id"]);
    const batchId = textOf(row["batch_id"]);
    if (classId === "" || sectionId === "" || batchId === "") continue;
    const key = portalGroupKey(classId, sectionId, batchId);
    const group = groups.get(key) ?? {
      key,
      classId,
      sectionId,
      batchId,
      subjectIds: [],
    };
    const subjectId = textOf(row["subject_id"]);
    if (subjectId !== "" && !group.subjectIds.includes(subjectId)) {
      group.subjectIds.push(subjectId);
    }
    groups.set(key, group);
  }
  return [...groups.values()];
}

/* -------------------------------------------------------------------------- *
 * Today's periods (class_schedules mirror)
 * -------------------------------------------------------------------------- */

export interface PortalPeriod {
  id: string;
  classId: string;
  sectionId: string;
  batchId: string;
  subjectId: string;
  /** `HH:MM` clock strings (wire times are instants on 1970-01-01). */
  startClock: string;
  endClock: string;
  startMinutes: number;
  endMinutes: number;
  room: string | null;
}

/** Wire time (`1970-01-01T08:00:00.000Z`) → `HH:MM` (classes module rule). */
export function wireTimeToClock(value: string): string {
  const match = /T(\d{2}:\d{2})/.exec(value);
  return match?.[1] ?? value.slice(0, 5);
}

function clockToMinutes(value: string): number {
  const [h = "0", m = "0"] = value.split(":");
  return Number(h) * 60 + Number(m);
}

/**
 * ISO weekday (1 = Monday … 7 = Sunday — `class_schedules.day_of_week`
 * convention) of a civil date; pure calendar arithmetic.
 */
export function isoWeekdayOfCivil(date: CivilDate): number {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun
  return jsDay === 0 ? 7 : jsDay;
}

/** The teacher's OWN periods on one ISO weekday, sorted by start time. */
export function deriveDayPeriods(
  schedules: readonly MirrorRow[],
  teacherId: string,
  isoWeekday: number,
): PortalPeriod[] {
  const periods: PortalPeriod[] = [];
  for (const row of schedules) {
    if (!isLive(row)) continue;
    if (row["teacher_id"] !== teacherId) continue;
    if (Number(row["day_of_week"]) !== isoWeekday) continue;
    const startClock = wireTimeToClock(textOf(row["start_time"]));
    const endClock = wireTimeToClock(textOf(row["end_time"]));
    periods.push({
      id: row.id,
      classId: textOf(row["class_id"]),
      sectionId: textOf(row["section_id"]),
      batchId: textOf(row["batch_id"]),
      subjectId: textOf(row["subject_id"]),
      startClock,
      endClock,
      startMinutes: clockToMinutes(startClock),
      endMinutes: clockToMinutes(endClock),
      room: typeof row["room"] === "string" ? row["room"] : null,
    });
  }
  return periods.sort(
    (a, b) => a.startMinutes - b.startMinutes || a.id.localeCompare(b.id),
  );
}

/** The period covering `nowMinutes` (start ≤ now < end), or null. */
export function currentPeriodId(
  periods: readonly PortalPeriod[],
  nowMinutes: number,
): string | null {
  return (
    periods.find(
      (p) => p.startMinutes <= nowMinutes && nowMinutes < p.endMinutes,
    )?.id ?? null
  );
}

/* -------------------------------------------------------------------------- *
 * My classes cards (roster size + attendance-taken-today)
 * -------------------------------------------------------------------------- */

export interface ClassCardData {
  group: TeacherGroup;
  studentCount: number;
  attendanceTakenToday: boolean;
}

/**
 * Per assigned group: count of ACTIVE live enrollments and whether a
 * student sheet exists for `today` (07 §7.5: nudges derive from the mirror,
 * so they work offline).
 */
export function deriveClassCards(input: {
  groups: readonly TeacherGroup[];
  enrollments: readonly MirrorRow[];
  sheets: readonly MirrorRow[];
  today: CivilDate;
}): ClassCardData[] {
  const { groups, enrollments, sheets, today } = input;
  return groups.map((group) => {
    const students = new Set<string>();
    for (const row of enrollments) {
      if (!isLive(row)) continue;
      if (row["status"] !== "active") continue;
      if (
        row["class_id"] !== group.classId ||
        row["section_id"] !== group.sectionId ||
        row["batch_id"] !== group.batchId
      ) {
        continue;
      }
      const studentId = textOf(row["student_id"]);
      if (studentId !== "") students.add(studentId);
    }
    const attendanceTakenToday = sheets.some(
      (sheet) =>
        sheet["sheet_type"] === "student" &&
        sheet["attendance_date"] === today &&
        sheet["class_id"] === group.classId &&
        sheet["section_id"] === group.sectionId &&
        sheet["batch_id"] === group.batchId,
    );
    return { group, studentCount: students.size, attendanceTakenToday };
  });
}

/* -------------------------------------------------------------------------- *
 * Pending marks entry (tests in active sessions missing my marks)
 * -------------------------------------------------------------------------- */

export interface PendingTest {
  testId: string;
  sessionId: string;
  subjectId: string;
  classId: string;
  sectionId: string | null;
  batchId: string;
  testDate: string;
  entered: number;
  expected: number;
}

/** Session states where marks entry is due (draft = not announced yet;
 * published = results are out). */
const ACTIVE_SESSION_STATUSES = new Set(["scheduled", "ongoing", "completed"]);

/**
 * Teacher ownership over a test group — same rule as the marks module:
 * class + batch + subject must be assigned; a NULL section (whole-class
 * test) is owned via ANY assigned section of that class/batch.
 */
export function teacherOwnsTest(
  groups: readonly TeacherGroup[],
  test: {
    classId: string;
    sectionId: string | null;
    batchId: string;
    subjectId: string;
  },
): boolean {
  return groups.some(
    (group) =>
      group.classId === test.classId &&
      group.batchId === test.batchId &&
      group.subjectIds.includes(test.subjectId) &&
      (test.sectionId === null || group.sectionId === test.sectionId),
  );
}

/**
 * The teacher's conducted-but-incomplete tests inside active sessions,
 * oldest test first (clear the backlog top-down). `enteredByTest` /
 * `expectedByTest` are precomputed maps (mark_entries counts / elective-
 * aware roster sizes) so this stays pure.
 */
export function derivePendingTests(input: {
  tests: readonly MirrorRow[];
  sessions: readonly MirrorRow[];
  groups: readonly TeacherGroup[];
  enteredByTest: ReadonlyMap<string, number>;
  expectedByTest: ReadonlyMap<string, number>;
  today: CivilDate;
}): PendingTest[] {
  const { tests, sessions, groups, enteredByTest, expectedByTest, today } =
    input;
  const sessionById = new Map(sessions.map((row) => [row.id, row]));
  const pending: PendingTest[] = [];
  for (const row of tests) {
    if (!isLive(row)) continue;
    const session = sessionById.get(textOf(row["test_session_id"]));
    if (session === undefined || !isLive(session)) continue;
    if (!ACTIVE_SESSION_STATUSES.has(textOf(session["status"]))) continue;
    const test = {
      classId: textOf(row["class_id"]),
      sectionId:
        typeof row["section_id"] === "string" ? row["section_id"] : null,
      batchId: textOf(row["batch_id"]),
      subjectId: textOf(row["subject_id"]),
    };
    if (!teacherOwnsTest(groups, test)) continue;
    const testDate = textOf(row["test_date"]);
    if (testDate > today) continue; // not conducted yet — nothing to enter
    const entered = enteredByTest.get(row.id) ?? 0;
    const expected = expectedByTest.get(row.id) ?? 0;
    if (expected > 0 && entered >= expected) continue;
    pending.push({
      testId: row.id,
      sessionId: session.id,
      testDate,
      entered,
      expected,
      ...test,
    });
  }
  return pending.sort(
    (a, b) =>
      a.testDate.localeCompare(b.testDate) || a.testId.localeCompare(b.testId),
  );
}

/* -------------------------------------------------------------------------- *
 * My attendance (own staff record + sheets I marked)
 * -------------------------------------------------------------------------- */

export interface OwnAttendanceDay {
  date: string;
  /** Exception status, or "present" (sheet exists, no exception row). */
  status: string;
  remarks: string | null;
  /** Leave-request seam (07 §5.2), when the entry carries one. */
  approvalStatus: string | null;
}

/**
 * The teacher's own record from TEACHER-type sheets: present by default on
 * marked days, exception entries (by `teacher_id`) override.
 */
export function deriveOwnAttendance(
  sheets: readonly MirrorRow[],
  entries: readonly MirrorRow[],
  teacherId: string,
): OwnAttendanceDay[] {
  const ownBySheet = new Map<string, MirrorRow>();
  for (const entry of entries) {
    if (entry["teacher_id"] === teacherId) {
      ownBySheet.set(textOf(entry["sheet_id"]), entry);
    }
  }
  return sheets
    .filter((sheet) => sheet["sheet_type"] === "teacher")
    .map((sheet) => {
      const entry = ownBySheet.get(sheet.id);
      return {
        date: textOf(sheet["attendance_date"]),
        status: entry === undefined ? "present" : textOf(entry["status"], "present"),
        remarks:
          entry !== undefined && typeof entry["remarks"] === "string"
            ? entry["remarks"]
            : null,
        approvalStatus:
          entry !== undefined && typeof entry["approval_status"] === "string"
            ? entry["approval_status"]
            : null,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

export interface MarkedSheetSummary {
  sheetId: string;
  date: string;
  classId: string;
  sectionId: string;
  batchId: string;
  groupKey: string;
}

/** Student sheets THIS USER marked (`marked_by` is a user id), newest first. */
export function deriveMarkedSheets(
  sheets: readonly MirrorRow[],
  userId: string,
): MarkedSheetSummary[] {
  return sheets
    .filter(
      (sheet) =>
        sheet["sheet_type"] === "student" && sheet["marked_by"] === userId,
    )
    .map((sheet) => {
      const classId = textOf(sheet["class_id"]);
      const sectionId = textOf(sheet["section_id"]);
      const batchId = textOf(sheet["batch_id"]);
      return {
        sheetId: sheet.id,
        date: textOf(sheet["attendance_date"]),
        classId,
        sectionId,
        batchId,
        groupKey: portalGroupKey(classId, sectionId, batchId),
      };
    })
    .sort(
      (a, b) =>
        b.date.localeCompare(a.date) || a.sheetId.localeCompare(b.sheetId),
    );
}

/* -------------------------------------------------------------------------- *
 * Payslips (mirror salary_payslips, R category — own rows only)
 * -------------------------------------------------------------------------- */

export interface PortalPayslip {
  id: string;
  /** Civil first-of-month (`YYYY-MM-01` on the wire). */
  period: string;
  status: string;
  /** Wire bigints are decimal strings (2^53 rule). */
  grossPaisa: bigint;
  netPaisa: bigint;
  /** Only PAID slips have a downloadable PDF (08 §2.2). */
  downloadable: boolean;
}

function paisaOf(value: unknown): bigint {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return 0n;
}

/** The teacher's OWN payslips, newest period first. */
export function derivePayslips(
  payslips: readonly MirrorRow[],
  teacherId: string,
): PortalPayslip[] {
  return payslips
    .filter((row) => row["teacher_id"] === teacherId)
    .map((row) => {
      const status = textOf(row["status"], "draft");
      return {
        id: row.id,
        period: textOf(row["period"]),
        status,
        grossPaisa: paisaOf(row["gross_paisa"]),
        netPaisa: paisaOf(row["net_paisa"]),
        downloadable: status === "paid",
      };
    })
    .sort(
      (a, b) => b.period.localeCompare(a.period) || a.id.localeCompare(b.id),
    );
}

/** `YYYY-MM…` → "July 2026" (payslip period label). */
export function formatPeriodLabel(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  if (!Number.isInteger(year) || month < 1 || month > 12) return period;
  return new Intl.DateTimeFormat("en", {
    month: "long",
    year: "numeric",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}
