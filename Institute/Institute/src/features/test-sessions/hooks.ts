"use client";

import { isStudentEnrolledInSubject } from "@/lib/marks";
import type { Role } from "@/lib/permissions";
import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";

/**
 * Test-sessions read hooks (06 §6.1): sessions/tests are Category R — the
 * screens READ the Dexie mirror (offline-viewable, teacher-scoped by the
 * pull bucket) and WRITE through online Server Actions, calling `syncNow()`
 * after a write so the mirror converges promptly.
 */

function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/* -------------------------------------------------------------------------- *
 * Scope
 * -------------------------------------------------------------------------- */

export interface TestSessionsScope {
  db: OfflineDb;
  role: Role;
  userId: string;
}

export function useTestSessionsScope(): TestSessionsScope | undefined {
  const ctx = useSyncContext();
  const session = useLiveData(
    () => (ctx === null ? undefined : getOfflineSession(ctx.db)),
    [ctx?.db.name],
  );
  if (ctx === null || session === undefined) return undefined;
  return { db: ctx.db, role: session.role, userId: session.userId };
}

/* -------------------------------------------------------------------------- *
 * Sessions list
 * -------------------------------------------------------------------------- */

export interface SessionListRow {
  id: string;
  name: string;
  sessionType: string;
  status: string;
  startDate: string;
  endDate: string;
  testCount: number;
}

export function useSessionList(
  db: OfflineDb | undefined,
): SessionListRow[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const [sessions, tests] = await Promise.all([
      db.test_sessions.toArray(),
      db.tests.toArray(),
    ]);
    const countBySession = new Map<string, number>();
    for (const test of tests) {
      if (test["deleted_at"] != null) continue;
      const sessionId = textOf(test["test_session_id"]);
      countBySession.set(sessionId, (countBySession.get(sessionId) ?? 0) + 1);
    }
    return sessions
      .filter((row) => row["deleted_at"] == null)
      .map((row) => ({
        id: row.id,
        name: textOf(row["name"], "Session"),
        sessionType: textOf(row["session_type"], "custom"),
        status: textOf(row["status"], "draft"),
        startDate: textOf(row["start_date"]),
        endDate: textOf(row["end_date"]),
        testCount: countBySession.get(row.id) ?? 0,
      }))
      .sort((a, b) => b.startDate.localeCompare(a.startDate));
  }, [db?.name]);
}

/* -------------------------------------------------------------------------- *
 * Session detail (tests matrix + per-test progress)
 * -------------------------------------------------------------------------- */

export interface SessionDetailInfo {
  id: string;
  name: string;
  sessionType: string;
  status: string;
  startDate: string;
  endDate: string;
  gradingSchemeName: string;
  academicSessionName: string;
}

export function useSessionInfo(
  db: OfflineDb | undefined,
  sessionId: string | undefined,
): SessionDetailInfo | null | undefined {
  return useLiveData(async () => {
    if (db === undefined || sessionId === undefined) return undefined;
    const row = await db.test_sessions.get(sessionId);
    if (row === undefined || row["deleted_at"] != null) return null;
    const [scheme, academicSession] = await Promise.all([
      typeof row["grading_scheme_id"] === "string"
        ? db.grading_schemes.get(row["grading_scheme_id"])
        : Promise.resolve(undefined),
      typeof row["academic_session_id"] === "string"
        ? db.academic_sessions.get(row["academic_session_id"])
        : Promise.resolve(undefined),
    ]);
    return {
      id: row.id,
      name: textOf(row["name"], "Session"),
      sessionType: textOf(row["session_type"], "custom"),
      status: textOf(row["status"], "draft"),
      startDate: textOf(row["start_date"]),
      endDate: textOf(row["end_date"]),
      gradingSchemeName: textOf(scheme?.["name"], "—"),
      academicSessionName: textOf(academicSession?.["name"], "—"),
    };
  }, [db?.name, sessionId]);
}

export interface SessionTestRow {
  id: string;
  subjectId: string;
  subjectName: string;
  classId: string;
  className: string;
  sectionId: string | null;
  sectionName: string;
  batchId: string;
  teacherName: string | null;
  testDate: string;
  durationMinutes: number;
  totalMarks: number;
  passingMarks: number | null;
  /** Entered cells / expected roster (elective-aware, lib/marks rule). */
  entered: number;
  expected: number;
}

export interface SessionTestGroup {
  classId: string;
  className: string;
  levelOrder: number;
  tests: SessionTestRow[];
}

export function useSessionTests(
  db: OfflineDb | undefined,
  sessionId: string | undefined,
): SessionTestGroup[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || sessionId === undefined) return undefined;
    const [testRows, entries, subjects, classes, sections, teachers] =
      await Promise.all([
        db.tests.where("test_session_id").equals(sessionId).toArray(),
        db.mark_entries.where("test_session_id").equals(sessionId).toArray(),
        db.subjects.toArray(),
        db.classes.toArray(),
        db.sections.toArray(),
        db.teachers.toArray(),
      ]);
    const subjectById = new Map(subjects.map((row) => [row.id, row]));
    const classById = new Map(classes.map((row) => [row.id, row]));
    const sectionById = new Map(sections.map((row) => [row.id, row]));
    const teacherById = new Map(teachers.map((row) => [row.id, row]));

    const enteredByTest = new Map<string, number>();
    for (const entry of entries) {
      const testId = textOf(entry["test_id"]);
      enteredByTest.set(testId, (enteredByTest.get(testId) ?? 0) + 1);
    }

    const groups = new Map<string, SessionTestGroup>();
    for (const row of testRows) {
      if (row["deleted_at"] != null) continue;
      const classId = textOf(row["class_id"]);
      const subjectId = textOf(row["subject_id"]);
      const batchId = textOf(row["batch_id"]);
      const sectionId =
        typeof row["section_id"] === "string" ? row["section_id"] : null;
      const expected = await expectedRosterCount(db, {
        classId,
        sectionId,
        batchId,
        subjectId,
      });
      const teacherId =
        typeof row["teacher_id"] === "string" ? row["teacher_id"] : null;
      const test: SessionTestRow = {
        id: row.id,
        subjectId,
        subjectName: textOf(subjectById.get(subjectId)?.["name"], "?"),
        classId,
        className: textOf(classById.get(classId)?.["name"], "?"),
        sectionId,
        sectionName:
          sectionId === null
            ? "All sections"
            : textOf(sectionById.get(sectionId)?.["name"], "?"),
        batchId,
        teacherName:
          teacherId === null
            ? null
            : textOf(teacherById.get(teacherId)?.["full_name"]) || null,
        testDate: textOf(row["test_date"]),
        durationMinutes:
          typeof row["duration_minutes"] === "number" ? row["duration_minutes"] : 0,
        totalMarks: typeof row["total_marks"] === "number" ? row["total_marks"] : 0,
        passingMarks:
          typeof row["passing_marks"] === "number" ? row["passing_marks"] : null,
        entered: enteredByTest.get(row.id) ?? 0,
        expected,
      };
      const group = groups.get(classId) ?? {
        classId,
        className: test.className,
        levelOrder: Number(classById.get(classId)?.["level_order"] ?? 0),
        tests: [],
      };
      group.tests.push(test);
      groups.set(classId, group);
    }
    for (const group of groups.values()) {
      group.tests.sort(
        (a, b) =>
          a.testDate.localeCompare(b.testDate) ||
          a.subjectName.localeCompare(b.subjectName),
      );
    }
    return [...groups.values()].sort(
      (a, b) => a.levelOrder - b.levelOrder || a.className.localeCompare(b.className),
    );
  }, [db?.name, sessionId]);
}

/** Elective-aware roster size for one test group (lib/marks rule). */
async function expectedRosterCount(
  db: OfflineDb,
  group: {
    classId: string;
    sectionId: string | null;
    batchId: string;
    subjectId: string;
  },
): Promise<number> {
  const enrollments =
    group.sectionId === null
      ? await db.enrollments
          .filter(
            (row) =>
              row["class_id"] === group.classId &&
              row["batch_id"] === group.batchId,
          )
          .toArray()
      : await db.enrollments
          .where("[class_id+section_id+batch_id]")
          .equals([group.classId, group.sectionId, group.batchId])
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
    if (isStudentEnrolledInSubject(chosen, group.subjectId)) {
      seen.add(studentId);
      count += 1;
    }
  }
  return count;
}

/* -------------------------------------------------------------------------- *
 * Picker option lists (create/edit dialogs)
 * -------------------------------------------------------------------------- */

export interface PickerOption {
  value: string;
  label: string;
}

export function useClassOptions(db: OfflineDb | undefined): PickerOption[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const classes = await db.classes.toArray();
    return classes
      .filter((row) => row["deleted_at"] == null)
      .sort((a, b) => Number(a["level_order"] ?? 0) - Number(b["level_order"] ?? 0))
      .map((row) => ({ value: row.id, label: textOf(row["name"], "?") }));
  }, [db?.name]);
}

export function useSectionOptions(
  db: OfflineDb | undefined,
  classId: string | undefined,
): PickerOption[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || classId === undefined || classId === "") return [];
    const sections = await db.sections.where("class_id").equals(classId).toArray();
    return sections
      .filter((row) => row["deleted_at"] == null)
      .map((row) => ({ value: row.id, label: textOf(row["name"], "?") }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [db?.name, classId]);
}

export function useSubjectOptions(db: OfflineDb | undefined): PickerOption[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const subjects = await db.subjects.toArray();
    return subjects
      .filter((row) => row["deleted_at"] == null)
      .map((row) => ({ value: row.id, label: textOf(row["name"], "?") }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [db?.name]);
}

export function useGradingSchemeOptions(
  db: OfflineDb | undefined,
): PickerOption[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const schemes = await db.grading_schemes.toArray();
    return schemes
      .filter((row) => row["deleted_at"] == null)
      .map((row) => ({
        value: row.id,
        label:
          textOf(row["name"], "Scheme") +
          (row["is_default"] === true ? " (default)" : ""),
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [db?.name]);
}

/** Subjects taught in a group (mirror `teacher_assignments`) — bulk add. */
export function useGroupSubjectIds(
  db: OfflineDb | undefined,
  group: { classId: string; sectionId: string | null } | null,
): string[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || group === null || group.classId === "") return [];
    const assignments = await db.teacher_assignments
      .filter(
        (row) =>
          row["deleted_at"] == null &&
          row["class_id"] === group.classId &&
          (group.sectionId === null || row["section_id"] === group.sectionId),
      )
      .toArray();
    return [
      ...new Set(
        assignments.flatMap((row) =>
          typeof row["subject_id"] === "string" ? [row["subject_id"]] : [],
        ),
      ),
    ];
  }, [db?.name, group?.classId, group?.sectionId]);
}
