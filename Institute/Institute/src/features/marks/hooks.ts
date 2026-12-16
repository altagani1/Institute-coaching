"use client";

import type { Role } from "@/lib/permissions";
import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";
import {
  deriveMarksRoster,
  gridTestFromMirror,
  recordedByStudent,
  textOf,
  type GridTest,
  type MarksRosterRow,
  type RecordedCell,
} from "@/features/marks/grid-core";

/**
 * Marks read hooks (06 §6.1): every offline read is a Dexie `liveQuery` over
 * the mirror — the grid renders instantly from local data and re-renders on
 * pull upserts and optimistic enqueue writes alike. Teachers see only tests
 * of their assigned groups (their pull bucket already scopes the mirror, but
 * the filter is re-applied here so a shared admin device scopes too).
 */

/* -------------------------------------------------------------------------- *
 * Scope
 * -------------------------------------------------------------------------- */

export interface MarksScope {
  db: OfflineDb;
  role: Role;
  userId: string;
}

export function useMarksScope(): MarksScope | undefined {
  const ctx = useSyncContext();
  const session = useLiveData(
    () => (ctx === null ? undefined : getOfflineSession(ctx.db)),
    [ctx?.db.name],
  );
  if (ctx === null || session === undefined) return undefined;
  return { db: ctx.db, role: session.role, userId: session.userId };
}

/* -------------------------------------------------------------------------- *
 * Sessions + tests (pickers)
 * -------------------------------------------------------------------------- */

export interface SessionOption {
  id: string;
  name: string;
  sessionType: string;
  status: string;
  startDate: string;
  endDate: string;
}

export function sessionOptionFromMirror(row: MirrorRow): SessionOption {
  return {
    id: row.id,
    name: textOf(row["name"], "Session"),
    sessionType: textOf(row["session_type"], "custom"),
    status: textOf(row["status"], "draft"),
    startDate: textOf(row["start_date"]),
    endDate: textOf(row["end_date"]),
  };
}

/** Teacher's assigned group predicate over a test row (null section = any). */
function teacherGroupsOwnTest(
  groups: readonly MirrorRow[],
  test: GridTest,
): boolean {
  return groups.some(
    (group) =>
      group["class_id"] === test.classId &&
      group["batch_id"] === test.batchId &&
      group["subject_id"] === test.subjectId &&
      (test.sectionId === null || group["section_id"] === test.sectionId),
  );
}

export interface TestOption {
  test: GridTest;
  subjectName: string;
  groupLabel: string;
  sessionId: string;
  sessionName: string;
  sessionStatus: string;
}

/**
 * Enterable tests, newest first: every live test row (admin) or the
 * teacher's assigned ones, joined with subject/class/section/session labels.
 */
export function useEnterableTests(
  scope: MarksScope | undefined,
): TestOption[] | undefined {
  return useLiveData(async () => {
    if (scope === undefined) return undefined;
    const { db, role, userId } = scope;
    const [testRows, sessions, subjects, classes, sections, batches] =
      await Promise.all([
        db.tests.toArray(),
        db.test_sessions.toArray(),
        db.subjects.toArray(),
        db.classes.toArray(),
        db.sections.toArray(),
        db.batches.toArray(),
      ]);

    let teacherGroups: MirrorRow[] | null = null;
    if (role === "teacher") {
      const teacher = await db.teachers
        .filter((row) => row["user_id"] === userId)
        .first();
      teacherGroups =
        teacher === undefined
          ? []
          : await db.teacher_assignments
              .where("teacher_id")
              .equals(teacher.id)
              .toArray();
    }

    const sessionById = new Map(sessions.map((row) => [row.id, row]));
    const subjectById = new Map(subjects.map((row) => [row.id, row]));
    const classById = new Map(classes.map((row) => [row.id, row]));
    const sectionById = new Map(sections.map((row) => [row.id, row]));
    const batchById = new Map(batches.map((row) => [row.id, row]));

    const options: TestOption[] = [];
    for (const row of testRows) {
      const test = gridTestFromMirror(row);
      if (test === null) continue;
      const session = sessionById.get(test.testSessionId);
      if (session === undefined || session["deleted_at"] != null) continue;
      if (teacherGroups !== null && !teacherGroupsOwnTest(teacherGroups, test)) {
        continue;
      }
      const className = textOf(classById.get(test.classId)?.["name"], "?");
      const sectionName =
        test.sectionId === null
          ? "All sections"
          : textOf(sectionById.get(test.sectionId)?.["name"], "?");
      const batchName = textOf(batchById.get(test.batchId)?.["name"], "");
      options.push({
        test,
        subjectName: textOf(subjectById.get(test.subjectId)?.["name"], "?"),
        groupLabel:
          `${className} – ${sectionName}` + (batchName === "" ? "" : ` · ${batchName}`),
        sessionId: test.testSessionId,
        sessionName: textOf(session["name"], "Session"),
        sessionStatus: textOf(session["status"], "draft"),
      });
    }
    return options.sort((a, b) => b.test.testDate.localeCompare(a.test.testDate));
  }, [scope?.db.name, scope?.role, scope?.userId]);
}

/* -------------------------------------------------------------------------- *
 * Grid data (roster + recorded cells)
 * -------------------------------------------------------------------------- */

export function useMarksRoster(
  db: OfflineDb | undefined,
  test: GridTest | null,
): MarksRosterRow[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || test === null) return undefined;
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

    const chosenByEnrollment = new Map<string, Set<string>>();
    for (const enrollment of enrollments) {
      const choices = await db.student_subjects
        .where("enrollment_id")
        .equals(enrollment.id)
        .toArray();
      chosenByEnrollment.set(
        enrollment.id,
        new Set(
          choices.flatMap((row) =>
            row["deleted_at"] == null && typeof row["subject_id"] === "string"
              ? [row["subject_id"]]
              : [],
          ),
        ),
      );
    }
    return deriveMarksRoster({
      test,
      enrollments,
      studentsById,
      chosenByEnrollment,
    });
  }, [db?.name, test?.id, test?.classId, test?.sectionId, test?.batchId, test?.subjectId]);
}

export interface GridCells {
  recorded: Map<string, RecordedCell>;
  /** Raw mirror rows keyed by entry id — for per-cell sync chips. */
  rowsByEntryId: Map<string, MirrorRow>;
}

export function useGridCells(
  db: OfflineDb | undefined,
  test: GridTest | null,
): GridCells | undefined {
  return useLiveData(async () => {
    if (db === undefined || test === null) return undefined;
    const entries = await db.mark_entries
      .where("test_session_id")
      .equals(test.testSessionId)
      .toArray();
    const subjectEntries = entries.filter(
      (row) => row["subject_id"] === test.subjectId,
    );
    return {
      recorded: recordedByStudent(subjectEntries, test.subjectId),
      rowsByEntryId: new Map(subjectEntries.map((row) => [row.id, row])),
    };
  }, [db?.name, test?.testSessionId, test?.subjectId]);
}

/** Display name for `entered_by` from the mirror (teachers carry user_id). */
export function useEnteredByLabel(
  db: OfflineDb | undefined,
  userId: string | undefined,
  selfUserId: string | undefined,
): string | undefined {
  return useLiveData(async () => {
    if (db === undefined || userId === undefined) return undefined;
    if (userId === selfUserId) return "you";
    const teacher = await db.teachers
      .filter((row) => row["user_id"] === userId)
      .first();
    return teacher === undefined ? undefined : textOf(teacher["full_name"]);
  }, [db?.name, userId, selfUserId]);
}
