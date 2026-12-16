import { describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import type { MirrorRow } from "@/offline/db";

import {
  currentPeriodId,
  deriveClassCards,
  deriveDayPeriods,
  deriveMarkedSheets,
  deriveOwnAttendance,
  derivePayslips,
  derivePendingTests,
  deriveTeacherGroups,
  formatPeriodLabel,
  isoWeekdayOfCivil,
  ownTeacherRow,
  portalGroupKey,
  teacherOwnsTest,
} from "@/features/portal/portal-core";

/**
 * Portal composition core (07 §7): the "(own)" scope rule is enforced in
 * these pure derivations — teacher A must NEVER see teacher B's groups,
 * periods, tests or payslips, even when the mirror carries both (shared /
 * admin devices hold wider mirrors than a teacher's own pull bucket).
 */

const TEACHER_A = "teacher-a";
const TEACHER_B = "teacher-b";
const USER_A = "user-a";

const TODAY = asCivilDate("2026-07-27"); // a Monday

function row(fields: Record<string, unknown> & { id: string }): MirrorRow {
  return fields;
}

const assignments: MirrorRow[] = [
  // Teacher A: class 9 / section blue / batch 26 — math + physics.
  row({ id: "as1", teacher_id: TEACHER_A, class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "math" }),
  row({ id: "as2", teacher_id: TEACHER_A, class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "phy" }),
  // Teacher A: class 10 / section green.
  row({ id: "as3", teacher_id: TEACHER_A, class_id: "c10", section_id: "sG", batch_id: "b26", subject_id: "math" }),
  // Teacher B's groups — must never leak into A's derivations.
  row({ id: "as4", teacher_id: TEACHER_B, class_id: "c9", section_id: "sR", batch_id: "b26", subject_id: "math" }),
  row({ id: "as5", teacher_id: TEACHER_B, class_id: "c8", section_id: "sB", batch_id: "b26", subject_id: "urdu" }),
  // A soft-deleted assignment of A's does not count.
  row({ id: "as6", teacher_id: TEACHER_A, class_id: "c7", section_id: "sX", batch_id: "b26", subject_id: "math", deleted_at: "2026-01-01T00:00:00Z" }),
];

describe("deriveTeacherGroups (scope rule)", () => {
  it("returns only teacher A's live groups, with subjects merged per triple", () => {
    const groups = deriveTeacherGroups(assignments, TEACHER_A);
    expect(groups.map((g) => g.key).sort()).toEqual([
      portalGroupKey("c10", "sG", "b26"),
      portalGroupKey("c9", "sB", "b26"),
    ]);
    const nine = groups.find((g) => g.classId === "c9");
    expect(nine?.subjectIds.sort()).toEqual(["math", "phy"]);
  });

  it("teacher A never sees teacher B's groups (and vice versa)", () => {
    const aKeys = deriveTeacherGroups(assignments, TEACHER_A).map((g) => g.key);
    const bKeys = deriveTeacherGroups(assignments, TEACHER_B).map((g) => g.key);
    expect(aKeys).not.toContain(portalGroupKey("c9", "sR", "b26"));
    expect(aKeys).not.toContain(portalGroupKey("c8", "sB", "b26"));
    expect(bKeys).not.toContain(portalGroupKey("c9", "sB", "b26"));
    expect(bKeys).toHaveLength(2);
  });

  it("an unknown teacher gets an empty scope, not everything", () => {
    expect(deriveTeacherGroups(assignments, "nobody")).toEqual([]);
  });
});

describe("ownTeacherRow", () => {
  const teachers = [
    row({ id: TEACHER_A, user_id: USER_A, full_name: "A" }),
    row({ id: TEACHER_B, user_id: "user-b", full_name: "B" }),
    row({ id: "gone", user_id: "user-gone", deleted_at: "2026-01-01T00:00:00Z" }),
  ];

  it("resolves by user link and skips tombstones", () => {
    expect(ownTeacherRow(teachers, USER_A)?.id).toBe(TEACHER_A);
    expect(ownTeacherRow(teachers, "user-gone")).toBeNull();
    expect(ownTeacherRow(teachers, "unknown")).toBeNull();
  });
});

describe("deriveDayPeriods + currentPeriodId", () => {
  const schedules: MirrorRow[] = [
    row({ id: "p1", teacher_id: TEACHER_A, class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "math", day_of_week: 1, start_time: "1970-01-01T08:00:00.000Z", end_time: "1970-01-01T08:40:00.000Z", room: "R1" }),
    row({ id: "p2", teacher_id: TEACHER_A, class_id: "c10", section_id: "sG", batch_id: "b26", subject_id: "math", day_of_week: 1, start_time: "1970-01-01T09:20:00.000Z", end_time: "1970-01-01T10:00:00.000Z", room: null }),
    // Different weekday and different teacher — both excluded.
    row({ id: "p3", teacher_id: TEACHER_A, class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "phy", day_of_week: 2, start_time: "1970-01-01T08:00:00.000Z", end_time: "1970-01-01T08:40:00.000Z" }),
    row({ id: "p4", teacher_id: TEACHER_B, class_id: "c9", section_id: "sR", batch_id: "b26", subject_id: "math", day_of_week: 1, start_time: "1970-01-01T08:00:00.000Z", end_time: "1970-01-01T08:40:00.000Z" }),
  ];

  it("filters to the teacher's own periods for the weekday, sorted by start", () => {
    const periods = deriveDayPeriods(schedules, TEACHER_A, 1);
    expect(periods.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(periods[0]).toMatchObject({ startClock: "08:00", endClock: "08:40", startMinutes: 480, room: "R1" });
  });

  it("highlights the period covering the current minute (start ≤ now < end)", () => {
    const periods = deriveDayPeriods(schedules, TEACHER_A, 1);
    expect(currentPeriodId(periods, 8 * 60 + 10)).toBe("p1");
    expect(currentPeriodId(periods, 8 * 60 + 40)).toBeNull(); // end is exclusive
    expect(currentPeriodId(periods, 9 * 60 + 30)).toBe("p2");
  });

  it("isoWeekdayOfCivil matches the timetable's 1=Mon…7=Sun convention", () => {
    expect(isoWeekdayOfCivil(asCivilDate("2026-07-27"))).toBe(1); // Monday
    expect(isoWeekdayOfCivil(asCivilDate("2026-07-26"))).toBe(7); // Sunday
  });
});

describe("deriveClassCards", () => {
  const groups = deriveTeacherGroups(assignments, TEACHER_A);
  const enrollments: MirrorRow[] = [
    row({ id: "e1", student_id: "s1", class_id: "c9", section_id: "sB", batch_id: "b26", status: "active" }),
    row({ id: "e2", student_id: "s2", class_id: "c9", section_id: "sB", batch_id: "b26", status: "active" }),
    row({ id: "e3", student_id: "s3", class_id: "c9", section_id: "sB", batch_id: "b26", status: "left" }),
    row({ id: "e4", student_id: "s4", class_id: "c9", section_id: "sR", batch_id: "b26", status: "active" }), // B's group
    row({ id: "e5", student_id: "s5", class_id: "c10", section_id: "sG", batch_id: "b26", status: "active", deleted_at: "2026-01-01T00:00:00Z" }),
  ];
  const sheets: MirrorRow[] = [
    row({ id: "sh1", sheet_type: "student", class_id: "c9", section_id: "sB", batch_id: "b26", attendance_date: TODAY }),
    row({ id: "sh2", sheet_type: "student", class_id: "c9", section_id: "sR", batch_id: "b26", attendance_date: TODAY }),
  ];

  it("counts only ACTIVE live enrollments of the group and flags today's sheet", () => {
    const cards = deriveClassCards({ groups, enrollments, sheets, today: TODAY });
    const nine = cards.find((c) => c.group.classId === "c9");
    const ten = cards.find((c) => c.group.classId === "c10");
    expect(nine).toMatchObject({ studentCount: 2, attendanceTakenToday: true });
    expect(ten).toMatchObject({ studentCount: 0, attendanceTakenToday: false });
  });
});

describe("derivePendingTests (ownership + active-session + conducted rules)", () => {
  const groups = deriveTeacherGroups(assignments, TEACHER_A);
  const sessions: MirrorRow[] = [
    row({ id: "ses1", status: "ongoing", name: "Monthly July" }),
    row({ id: "ses2", status: "draft", name: "Drafted" }),
    row({ id: "ses3", status: "published", name: "Done" }),
  ];
  const tests: MirrorRow[] = [
    // Owned, active session, conducted, incomplete → pending.
    row({ id: "t1", test_session_id: "ses1", class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "math", test_date: "2026-07-20" }),
    // Owned via NULL section (whole-class), incomplete → pending.
    row({ id: "t2", test_session_id: "ses1", class_id: "c9", section_id: null, batch_id: "b26", subject_id: "phy", test_date: "2026-07-21" }),
    // Teacher B's section — not A's.
    row({ id: "t3", test_session_id: "ses1", class_id: "c9", section_id: "sR", batch_id: "b26", subject_id: "math", test_date: "2026-07-20" }),
    // Subject A does not teach in that class.
    row({ id: "t4", test_session_id: "ses1", class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "urdu", test_date: "2026-07-20" }),
    // Draft session → not yet actionable.
    row({ id: "t5", test_session_id: "ses2", class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "math", test_date: "2026-07-20" }),
    // Published session → done.
    row({ id: "t6", test_session_id: "ses3", class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "math", test_date: "2026-06-20" }),
    // Not conducted yet.
    row({ id: "t7", test_session_id: "ses1", class_id: "c9", section_id: "sB", batch_id: "b26", subject_id: "math", test_date: "2026-08-01" }),
    // Complete (entered == expected) → not pending.
    row({ id: "t8", test_session_id: "ses1", class_id: "c10", section_id: "sG", batch_id: "b26", subject_id: "math", test_date: "2026-07-22" }),
  ];

  it("keeps only teacher A's incomplete, conducted tests in active sessions", () => {
    const pending = derivePendingTests({
      tests,
      sessions,
      groups,
      enteredByTest: new Map([
        ["t1", 5],
        ["t8", 20],
      ]),
      expectedByTest: new Map([
        ["t1", 30],
        ["t2", 60],
        ["t8", 20],
      ]),
      today: TODAY,
    });
    expect(pending.map((t) => t.testId)).toEqual(["t1", "t2"]);
    expect(pending[0]).toMatchObject({ entered: 5, expected: 30, sessionId: "ses1" });
  });

  it("teacherOwnsTest tolerates a NULL section only within assigned class+batch+subject", () => {
    expect(
      teacherOwnsTest(groups, { classId: "c9", sectionId: null, batchId: "b26", subjectId: "math" }),
    ).toBe(true);
    expect(
      teacherOwnsTest(groups, { classId: "c8", sectionId: null, batchId: "b26", subjectId: "math" }),
    ).toBe(false);
    expect(
      teacherOwnsTest(groups, { classId: "c9", sectionId: "sR", batchId: "b26", subjectId: "math" }),
    ).toBe(false);
  });
});

describe("deriveOwnAttendance + deriveMarkedSheets", () => {
  const sheets: MirrorRow[] = [
    row({ id: "d1", sheet_type: "teacher", attendance_date: "2026-07-01" }),
    row({ id: "d2", sheet_type: "teacher", attendance_date: "2026-07-02" }),
    row({ id: "d3", sheet_type: "student", attendance_date: "2026-07-02", class_id: "c9", section_id: "sB", batch_id: "b26", marked_by: USER_A }),
    row({ id: "d4", sheet_type: "student", attendance_date: "2026-07-03", class_id: "c9", section_id: "sR", batch_id: "b26", marked_by: "user-b" }),
  ];
  const entries: MirrorRow[] = [
    row({ id: "en1", sheet_id: "d1", teacher_id: TEACHER_A, status: "late", remarks: "traffic" }),
    row({ id: "en2", sheet_id: "d2", teacher_id: TEACHER_B, status: "absent" }),
  ];

  it("own record: exception overrides, default present, other teachers' entries ignored", () => {
    const record = deriveOwnAttendance(sheets, entries, TEACHER_A);
    expect(record).toEqual([
      { date: "2026-07-02", status: "present", remarks: null, approvalStatus: null },
      { date: "2026-07-01", status: "late", remarks: "traffic", approvalStatus: null },
    ]);
  });

  it("marked sheets: only the caller's marked_by student sheets", () => {
    const mine = deriveMarkedSheets(sheets, USER_A);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      sheetId: "d3",
      groupKey: portalGroupKey("c9", "sB", "b26"),
    });
  });
});

describe("derivePayslips (own rows only, wire decoding)", () => {
  const payslips: MirrorRow[] = [
    row({ id: "sl1", teacher_id: TEACHER_A, period: "2026-07-01", status: "paid", gross_paisa: "5000000", net_paisa: "5300000" }),
    row({ id: "sl2", teacher_id: TEACHER_A, period: "2026-06-01", status: "draft", gross_paisa: "5000000", net_paisa: "5000000" }),
    row({ id: "sl3", teacher_id: TEACHER_B, period: "2026-07-01", status: "paid", gross_paisa: "9000000", net_paisa: "9000000" }),
  ];

  it("returns teacher A's slips newest first; only paid slips download", () => {
    const mine = derivePayslips(payslips, TEACHER_A);
    expect(mine.map((s) => s.id)).toEqual(["sl1", "sl2"]);
    expect(mine[0]).toMatchObject({
      netPaisa: 5_300_000n,
      grossPaisa: 5_000_000n,
      downloadable: true,
    });
    expect(mine[1]?.downloadable).toBe(false);
    // B's slip is invisible to A.
    expect(mine.some((s) => s.id === "sl3")).toBe(false);
  });

  it("formats the civil period as a month label", () => {
    expect(formatPeriodLabel("2026-07-01")).toBe("July 2026");
    expect(formatPeriodLabel("garbage")).toBe("garbage");
  });
});
