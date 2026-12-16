"use client";

import { deriveRoster } from "@/features/attendance/register-core";
import { isStudentEnrolledInSubject } from "@/lib/marks";
import { monthRange, type CivilDate } from "@/lib/dates";
import type { Role } from "@/lib/permissions";
import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";

import {
  currentPeriodId,
  deriveClassCards,
  deriveDayPeriods,
  deriveMarkedSheets,
  deriveOwnAttendance,
  derivePayslips,
  derivePendingTests,
  deriveTeacherGroups,
  isoWeekdayOfCivil,
  ownTeacherRow,
  teacherOwnsTest,
  textOf,
  type ClassCardData,
  type MarkedSheetSummary,
  type OwnAttendanceDay,
  type PendingTest,
  type PortalPayslip,
  type PortalPeriod,
  type TeacherGroup,
} from "@/features/portal/portal-core";

/**
 * Portal read hooks (07 §7): every read is a Dexie live query over mirrors
 * OTHER modules own — the portal is composition, so the only logic here is
 * "which index" plus the pure scope derivations in `portal-core.ts`.
 * Everything is self-scoped to the signed-in teacher; `undefined` = loading.
 */

/* -------------------------------------------------------------------------- *
 * Scope
 * -------------------------------------------------------------------------- */

export interface PortalScope {
  db: OfflineDb;
  role: Role;
  userId: string;
}

export function usePortalScope(): PortalScope | undefined {
  const ctx = useSyncContext();
  const session = useLiveData(
    () => (ctx === null ? undefined : getOfflineSession(ctx.db)),
    [ctx?.db.name],
  );
  if (ctx === null || session === undefined) return undefined;
  return { db: ctx.db, role: session.role, userId: session.userId };
}

/** The signed-in user's teacher row; `null` = definitively none. */
export function useOwnTeacher(
  scope: PortalScope | undefined,
): MirrorRow | null | undefined {
  return useLiveData(async () => {
    if (scope === undefined) return undefined;
    const teachers = await scope.db.teachers.toArray();
    return ownTeacherRow(teachers, scope.userId);
  }, [scope?.db.name, scope?.userId]);
}

/* -------------------------------------------------------------------------- *
 * Structure labels (shared join maps)
 * -------------------------------------------------------------------------- */

export interface StructureLabels {
  classes: Map<string, string>;
  sections: Map<string, string>;
  batches: Map<string, string>;
  subjects: Map<string, string>;
}

export function useStructureLabels(
  db: OfflineDb | undefined,
): StructureLabels | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const [classes, sections, batches, subjects] = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
      db.batches.toArray(),
      db.subjects.toArray(),
    ]);
    const toMap = (rows: MirrorRow[]): Map<string, string> =>
      new Map(rows.map((row) => [row.id, textOf(row["name"], "?")]));
    return {
      classes: toMap(classes),
      sections: toMap(sections),
      batches: toMap(batches),
      subjects: toMap(subjects),
    };
  }, [db?.name]);
}

/** `Class – Section · Batch` (attendance module label convention). */
export function groupLabel(
  labels: StructureLabels,
  group: { classId: string; sectionId: string | null; batchId: string },
): string {
  const cls = labels.classes.get(group.classId) ?? "?";
  const section =
    group.sectionId === null
      ? "All sections"
      : (labels.sections.get(group.sectionId) ?? "?");
  const batch = labels.batches.get(group.batchId) ?? "?";
  return `${cls} – ${section} · ${batch}`;
}

/* -------------------------------------------------------------------------- *
 * Assigned groups
 * -------------------------------------------------------------------------- */

export function useTeacherGroups(
  db: OfflineDb | undefined,
  teacherId: string | undefined,
): TeacherGroup[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || teacherId === undefined) return undefined;
    const assignments = await db.teacher_assignments
      .where("teacher_id")
      .equals(teacherId)
      .toArray();
    return deriveTeacherGroups(assignments, teacherId);
  }, [db?.name, teacherId]);
}

/* -------------------------------------------------------------------------- *
 * Today strip (class_schedules mirror)
 * -------------------------------------------------------------------------- */

export interface TodayPeriods {
  periods: PortalPeriod[];
  currentId: string | null;
}

export function useTodayPeriods(
  db: OfflineDb | undefined,
  teacherId: string | undefined,
  today: CivilDate,
  nowMinutes: number,
): TodayPeriods | undefined {
  return useLiveData(async () => {
    if (db === undefined || teacherId === undefined) return undefined;
    const schedules = await db.class_schedules
      .where("teacher_id")
      .equals(teacherId)
      .toArray();
    const periods = deriveDayPeriods(
      schedules,
      teacherId,
      isoWeekdayOfCivil(today),
    );
    return { periods, currentId: currentPeriodId(periods, nowMinutes) };
  }, [db?.name, teacherId, today, nowMinutes]);
}

/* -------------------------------------------------------------------------- *
 * My classes cards
 * -------------------------------------------------------------------------- */

export function useClassCards(
  db: OfflineDb | undefined,
  groups: TeacherGroup[] | undefined,
  today: CivilDate,
): ClassCardData[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || groups === undefined) return undefined;
    const enrollments: MirrorRow[] = [];
    const sheets: MirrorRow[] = [];
    for (const group of groups) {
      const triple = [group.classId, group.sectionId, group.batchId];
      const [groupEnrollments, groupSheets] = await Promise.all([
        db.enrollments
          .where("[class_id+section_id+batch_id]")
          .equals(triple)
          .toArray(),
        db.attendance_sheets
          .where("[class_id+section_id+batch_id+attendance_date]")
          .equals([...triple, today])
          .toArray(),
      ]);
      enrollments.push(...groupEnrollments);
      sheets.push(...groupSheets);
    }
    return deriveClassCards({ groups, enrollments, sheets, today });
  }, [db?.name, groups?.map((g) => g.key).join(","), today]);
}

/* -------------------------------------------------------------------------- *
 * Pending marks entry
 * -------------------------------------------------------------------------- */

export interface PendingTestView extends PendingTest {
  subjectName: string;
  sessionName: string;
  groupLabelText: string;
}

/** Elective-aware roster size for one test group (lib/marks rule). */
async function expectedRosterCount(
  db: OfflineDb,
  test: {
    classId: string;
    sectionId: string | null;
    batchId: string;
    subjectId: string;
  },
): Promise<number> {
  const enrollments =
    test.sectionId === null
      ? await db.enrollments
          .filter(
            (row) =>
              row["class_id"] === test.classId &&
              row["batch_id"] === test.batchId,
          )
          .toArray()
      : await db.enrollments
          .where("[class_id+section_id+batch_id]")
          .equals([test.classId, test.sectionId, test.batchId])
          .toArray();
  let count = 0;
  const seen = new Set<string>();
  for (const enrollment of enrollments) {
    if (enrollment["deleted_at"] != null) continue;
    if (enrollment["status"] !== "active") continue;
    const studentId = textOf(enrollment["student_id"]);
    if (studentId === "" || seen.has(studentId)) continue;
    const choices = await db.student_subjects
      .where("enrollment_id")
      .equals(enrollment.id)
      .toArray();
    const chosen = new Set(
      choices.flatMap((row) =>
        row["deleted_at"] == null && typeof row["subject_id"] === "string"
          ? [row["subject_id"]]
          : [],
      ),
    );
    if (isStudentEnrolledInSubject(chosen, test.subjectId)) {
      seen.add(studentId);
      count += 1;
    }
  }
  return count;
}

export function usePendingTests(
  db: OfflineDb | undefined,
  groups: TeacherGroup[] | undefined,
  today: CivilDate,
): PendingTestView[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || groups === undefined) return undefined;
    const [tests, sessions, subjects] = await Promise.all([
      db.tests.toArray(),
      db.test_sessions.toArray(),
      db.subjects.toArray(),
    ]);

    // Entered cells per test (absent counts as entered).
    const enteredByTest = new Map<string, number>();
    for (const entry of await db.mark_entries.toArray()) {
      const testId = textOf(entry["test_id"]);
      if (testId === "") continue;
      enteredByTest.set(testId, (enteredByTest.get(testId) ?? 0) + 1);
    }

    // Expected roster sizes only for owned, conducted candidates.
    const expectedByTest = new Map<string, number>();
    for (const row of tests) {
      if (row["deleted_at"] != null) continue;
      const shape = {
        classId: textOf(row["class_id"]),
        sectionId:
          typeof row["section_id"] === "string" ? row["section_id"] : null,
        batchId: textOf(row["batch_id"]),
        subjectId: textOf(row["subject_id"]),
      };
      if (!teacherOwnsTest(groups, shape)) continue;
      if (textOf(row["test_date"]) > today) continue;
      expectedByTest.set(row.id, await expectedRosterCount(db, shape));
    }

    const pending = derivePendingTests({
      tests,
      sessions,
      groups,
      enteredByTest,
      expectedByTest,
      today,
    });

    const labels = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
      db.batches.toArray(),
    ]).then(([classes, sections, batches]) => ({
      classes: new Map(classes.map((r) => [r.id, textOf(r["name"], "?")])),
      sections: new Map(sections.map((r) => [r.id, textOf(r["name"], "?")])),
      batches: new Map(batches.map((r) => [r.id, textOf(r["name"], "?")])),
      subjects: new Map<string, string>(),
    }));
    const subjectById = new Map(
      subjects.map((r) => [r.id, textOf(r["name"], "?")]),
    );
    const sessionById = new Map(sessions.map((r) => [r.id, r]));
    return pending.map((test) => ({
      ...test,
      subjectName: subjectById.get(test.subjectId) ?? "?",
      sessionName: textOf(sessionById.get(test.sessionId)?.["name"], "Session"),
      groupLabelText: groupLabel(labels, test),
    }));
  }, [db?.name, groups?.map((g) => g.key).join(","), today]);
}

/* -------------------------------------------------------------------------- *
 * My tests (every owned test, grouped by session)
 * -------------------------------------------------------------------------- */

export interface MyTestRow {
  testId: string;
  subjectName: string;
  groupLabelText: string;
  testDate: string;
  totalMarks: number;
  entered: number;
  expected: number;
}

export interface MyTestSessionGroup {
  sessionId: string;
  sessionName: string;
  sessionStatus: string;
  startDate: string;
  tests: MyTestRow[];
}

/** All of the teacher's tests across sessions, newest session first. */
export function useMyTests(
  db: OfflineDb | undefined,
  groups: TeacherGroup[] | undefined,
): MyTestSessionGroup[] | undefined {
  const labels = useStructureLabels(db);
  return useLiveData(async () => {
    if (db === undefined || groups === undefined || labels === undefined) {
      return undefined;
    }
    const [tests, sessions] = await Promise.all([
      db.tests.toArray(),
      db.test_sessions.toArray(),
    ]);
    const enteredByTest = new Map<string, number>();
    for (const entry of await db.mark_entries.toArray()) {
      const testId = textOf(entry["test_id"]);
      if (testId === "") continue;
      enteredByTest.set(testId, (enteredByTest.get(testId) ?? 0) + 1);
    }

    const sessionById = new Map(sessions.map((row) => [row.id, row]));
    const bySession = new Map<string, MyTestSessionGroup>();
    for (const row of tests) {
      if (row["deleted_at"] != null) continue;
      const session = sessionById.get(textOf(row["test_session_id"]));
      if (session === undefined || session["deleted_at"] != null) continue;
      const shape = {
        classId: textOf(row["class_id"]),
        sectionId:
          typeof row["section_id"] === "string" ? row["section_id"] : null,
        batchId: textOf(row["batch_id"]),
        subjectId: textOf(row["subject_id"]),
      };
      if (!teacherOwnsTest(groups, shape)) continue;
      const group = bySession.get(session.id) ?? {
        sessionId: session.id,
        sessionName: textOf(session["name"], "Session"),
        sessionStatus: textOf(session["status"], "draft"),
        startDate: textOf(session["start_date"]),
        tests: [],
      };
      group.tests.push({
        testId: row.id,
        subjectName: labels.subjects.get(shape.subjectId) ?? "?",
        groupLabelText: groupLabel(labels, shape),
        testDate: textOf(row["test_date"]),
        totalMarks:
          typeof row["total_marks"] === "number" ? row["total_marks"] : 0,
        entered: enteredByTest.get(row.id) ?? 0,
        expected: await expectedRosterCount(db, shape),
      });
      bySession.set(session.id, group);
    }
    for (const group of bySession.values()) {
      group.tests.sort(
        (a, b) =>
          a.testDate.localeCompare(b.testDate) ||
          a.subjectName.localeCompare(b.subjectName),
      );
    }
    return [...bySession.values()].sort((a, b) =>
      b.startDate.localeCompare(a.startDate),
    );
  }, [db?.name, groups?.map((g) => g.key).join(","), labels !== undefined]);
}

/* -------------------------------------------------------------------------- *
 * My attendance (own record + sheets I marked)
 * -------------------------------------------------------------------------- */

export function useOwnAttendanceMonth(
  db: OfflineDb | undefined,
  teacherId: string | undefined,
  monthOf: CivilDate,
): OwnAttendanceDay[] | undefined {
  const { start, end } = monthRange(monthOf);
  return useLiveData(async () => {
    if (db === undefined || teacherId === undefined) return undefined;
    const sheets = await db.attendance_sheets
      .where("[sheet_type+attendance_date]")
      .between(["teacher", start], ["teacher", end], true, true)
      .toArray();
    const entries: MirrorRow[] = [];
    for (const sheet of sheets) {
      const entry = await db.attendance_entries
        .where("[sheet_id+teacher_id]")
        .equals([sheet.id, teacherId])
        .first();
      if (entry !== undefined) entries.push(entry);
    }
    return deriveOwnAttendance(sheets, entries, teacherId);
  }, [db?.name, teacherId, start, end]);
}

export interface MarkedSheetView extends MarkedSheetSummary {
  groupLabelText: string;
  rosterCount: number | null;
}

export function useMarkedSheetsMonth(
  db: OfflineDb | undefined,
  userId: string | undefined,
  monthOf: CivilDate,
): MarkedSheetView[] | undefined {
  const { start, end } = monthRange(monthOf);
  return useLiveData(async () => {
    if (db === undefined || userId === undefined) return undefined;
    const sheets = await db.attendance_sheets
      .where("attendance_date")
      .between(start, end, true, true)
      .toArray();
    const marked = deriveMarkedSheets(sheets, userId);
    const sheetById = new Map(sheets.map((row) => [row.id, row]));
    const [classes, sections, batches] = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
      db.batches.toArray(),
    ]);
    const labels = {
      classes: new Map(classes.map((r) => [r.id, textOf(r["name"], "?")])),
      sections: new Map(sections.map((r) => [r.id, textOf(r["name"], "?")])),
      batches: new Map(batches.map((r) => [r.id, textOf(r["name"], "?")])),
      subjects: new Map<string, string>(),
    };
    return marked.map((sheet) => {
      const roster = sheetById.get(sheet.sheetId)?.["roster_count"];
      return {
        ...sheet,
        groupLabelText: groupLabel(labels, sheet),
        rosterCount: typeof roster === "number" ? roster : null,
      };
    });
  }, [db?.name, userId, start, end]);
}

/* -------------------------------------------------------------------------- *
 * My students (rosters per assigned group)
 * -------------------------------------------------------------------------- */

export interface GroupRoster {
  group: TeacherGroup;
  groupLabelText: string;
  students: {
    id: string;
    name: string;
    rollNo: string | null;
    admissionNo: string | null;
  }[];
}

/**
 * Date-sensitive rosters for every assigned group (07 §5.7 rule via the
 * attendance module's `deriveRoster`), one section per card.
 */
export function useGroupRosters(
  db: OfflineDb | undefined,
  groups: TeacherGroup[] | undefined,
  today: CivilDate,
): GroupRoster[] | undefined {
  const labels = useStructureLabels(db);
  return useLiveData(async () => {
    if (db === undefined || groups === undefined || labels === undefined) {
      return undefined;
    }
    const rosters: GroupRoster[] = [];
    for (const group of groups) {
      const enrollments = await db.enrollments
        .where("[class_id+section_id+batch_id]")
        .equals([group.classId, group.sectionId, group.batchId])
        .toArray();
      const studentIds = [
        ...new Set(
          enrollments.flatMap((row) =>
            typeof row["student_id"] === "string" ? [row["student_id"]] : [],
          ),
        ),
      ];
      const students = await db.students.bulkGet(studentIds);
      const studentsById = new Map<string, MirrorRow>();
      for (const student of students) {
        if (student !== undefined) studentsById.set(student.id, student);
      }
      const roster = deriveRoster(enrollments, studentsById, today);
      rosters.push({
        group,
        groupLabelText: groupLabel(labels, group),
        students: roster.map((member) => ({
          id: member.subjectId,
          name: member.name,
          rollNo: member.rollNo,
          admissionNo: textOf(
            studentsById.get(member.subjectId)?.["admission_no"],
          ) || null,
        })),
      });
    }
    return rosters.sort((a, b) =>
      a.groupLabelText.localeCompare(b.groupLabelText),
    );
  }, [db?.name, groups?.map((g) => g.key).join(","), today, labels !== undefined]);
}

/* -------------------------------------------------------------------------- *
 * Payslips
 * -------------------------------------------------------------------------- */

export function useOwnPayslips(
  db: OfflineDb | undefined,
  teacherId: string | undefined,
): PortalPayslip[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || teacherId === undefined) return undefined;
    const payslips = await db.salary_payslips
      .where("teacher_id")
      .equals(teacherId)
      .toArray();
    return derivePayslips(payslips, teacherId);
  }, [db?.name, teacherId]);
}
