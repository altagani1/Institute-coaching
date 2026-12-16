"use client";

import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import type {
  AssignmentRow,
  BatchRow,
  ClassRow,
  SectionRow,
  SubjectAssignmentsRow,
  SubjectRow,
  TeacherRow,
} from "../types";

/**
 * Subjects-module Dexie read hooks (06 §6.1). Reads are live queries over
 * the role-scoped mirror; tombstones are filtered here.
 */

function live<T extends { deleted_at?: string | null }>(rows: T[]): T[] {
  return rows.filter((row) => row.deleted_at == null);
}

export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

export function useSubjects(db: OfflineDb | null): SubjectRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.subjects.toArray()) as SubjectRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

export function useTeachers(db: OfflineDb | null): TeacherRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.teachers.toArray()) as TeacherRow[]);
    return rows
      .filter((row) => row.employment_status === "active")
      .sort((a, b) => a.full_name.localeCompare(b.full_name));
  }, [db?.name]);
}

export function useStructure(db: OfflineDb | null):
  | {
      classes: ClassRow[];
      sections: SectionRow[];
      batches: BatchRow[];
    }
  | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [classesRaw, sectionsRaw, batchesRaw] = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
      db.batches.toArray(),
    ]);
    return {
      classes: live(classesRaw as ClassRow[]).sort(
        (a, b) => a.level_order - b.level_order,
      ),
      sections: live(sectionsRaw as SectionRow[]).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      batches: live(batchesRaw as BatchRow[]).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    };
  }, [db?.name]);
}

/** Live per-subject assignment counts (subject list column). */
export function useAssignmentCounts(
  db: OfflineDb | null,
): Map<string, number> | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live(
      (await db.teacher_assignments.toArray()) as AssignmentRow[],
    );
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.subject_id, (counts.get(row.subject_id) ?? 0) + 1);
    }
    return counts;
  }, [db?.name]);
}

/**
 * The assignment matrix for one batch (07 §2.2): subject rows × their live
 * `teacher_assignments`, names resolved from the mirror.
 */
export function useSubjectAssignments(
  db: OfflineDb | null,
  batchId: string | undefined,
): SubjectAssignmentsRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || batchId === undefined) return undefined;
    const [subjectsRaw, assignmentsRaw, teachersRaw, classesRaw, sectionsRaw] =
      await Promise.all([
        db.subjects.toArray(),
        db.teacher_assignments.toArray(),
        db.teachers.toArray(),
        db.classes.toArray(),
        db.sections.toArray(),
      ]);
    const subjects = subjectsRaw as SubjectRow[];
    const assignments = assignmentsRaw as AssignmentRow[];
    const teachers = teachersRaw as TeacherRow[];
    const classes = classesRaw as ClassRow[];
    const sections = sectionsRaw as SectionRow[];
    const teacherName = new Map(teachers.map((row) => [row.id, row.full_name]));
    const className = new Map(classes.map((row) => [row.id, row.name]));
    const sectionName = new Map(sections.map((row) => [row.id, row.name]));

    const byBatch = live(assignments).filter(
      (row) => row.batch_id === batchId,
    );
    return live(subjects)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((subject) => ({
        subject,
        assignments: byBatch
          .filter((row) => row.subject_id === subject.id)
          .map((assignment) => ({
            assignment,
            teacherName: teacherName.get(assignment.teacher_id) ?? "Teacher",
            className: className.get(assignment.class_id) ?? "",
            sectionName: sectionName.get(assignment.section_id) ?? "",
          }))
          .sort((a, b) =>
            `${a.className} ${a.sectionName}`.localeCompare(
              `${b.className} ${b.sectionName}`,
            ),
          ),
      }));
  }, [db?.name, batchId]);
}

/** Default batch for the matrix: current session's active batch. */
export function useDefaultBatchId(db: OfflineDb | null): string | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [sessions, batchesRaw] = await Promise.all([
      db.academic_sessions.toArray(),
      db.batches.toArray(),
    ]);
    const batches = batchesRaw as BatchRow[];
    const current = sessions.find(
      (row) => row["is_current"] === true && row.deleted_at == null,
    );
    const liveBatches = live(batches);
    return (
      liveBatches.find(
        (batch) =>
          batch.status === "active" &&
          current !== undefined &&
          batch.academic_session_id === current.id,
      )?.id ?? liveBatches.find((batch) => batch.status === "active")?.id
    );
  }, [db?.name]);
}
