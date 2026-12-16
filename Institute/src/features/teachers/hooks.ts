"use client";

import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import type {
  AssignmentGroup,
  AssignmentRow,
  PerformanceNoteRow,
  QualificationRow,
  SalaryRevisionRow,
  TeacherRow,
} from "./types";

/**
 * Teachers-module Dexie read hooks (06 §6.1 — the hook layer owns index
 * choices; components never import `src/offline/db.ts` directly). Every
 * hook returns `undefined` while the first live query resolves (skeleton
 * state) and filters tombstones.
 */

function live<T extends { deleted_at?: string | null }>(rows: T[]): T[] {
  return rows.filter((row) => row.deleted_at == null);
}

/** Untyped mirror value → display text (never `[object Object]`). */
function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

/** The mounted offline scope, or `null` (SSR / non-sync session). */
export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

export function useTeachers(db: OfflineDb | null): TeacherRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.teachers.toArray()) as TeacherRow[]);
    return rows.sort((a, b) => a.full_name.localeCompare(b.full_name));
  }, [db?.name]);
}

/** `null` = definitively missing/deleted; `undefined` = still loading. */
export function useTeacher(
  db: OfflineDb | null,
  teacherId: string | undefined,
): TeacherRow | null | undefined {
  return useLiveData(async () => {
    if (db === null || teacherId === undefined) return undefined;
    const row = (await db.teachers.get(teacherId)) as TeacherRow | undefined;
    return row === undefined || row.deleted_at != null ? null : row;
  }, [db?.name, teacherId]);
}

export function useTeacherQualifications(
  db: OfflineDb | null,
  teacherId: string | undefined,
): QualificationRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || teacherId === undefined) return undefined;
    const rows = live(
      (await db.teacher_qualifications
        .where("teacher_id")
        .equals(teacherId)
        .toArray()) as QualificationRow[],
    );
    return rows.sort(
      (a, b) => (b.year_completed ?? 0) - (a.year_completed ?? 0),
    );
  }, [db?.name, teacherId]);
}

export function usePerformanceNotes(
  db: OfflineDb | null,
  teacherId: string | undefined,
): PerformanceNoteRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || teacherId === undefined) return undefined;
    const rows = live(
      (await db.teacher_performance_notes
        .where("teacher_id")
        .equals(teacherId)
        .toArray()) as PerformanceNoteRow[],
    );
    // Newest first; optimistic rows may lack created_at → sort them first.
    return rows.sort((a, b) =>
      (b.created_at ?? "9999") < (a.created_at ?? "9999") ? -1 : 1,
    );
  }, [db?.name, teacherId]);
}

export function useSalaryHistory(
  db: OfflineDb | null,
  teacherId: string | undefined,
): SalaryRevisionRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || teacherId === undefined) return undefined;
    const rows = (await db.teacher_salary_revisions
      .where("teacher_id")
      .equals(teacherId)
      .toArray()) as SalaryRevisionRow[];
    return rows.sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1));
  }, [db?.name, teacherId]);
}

/**
 * Assignments READ view (07 §4.2 — shared ownership: editing lives in the
 * subjects module): live `teacher_assignments` joined to batch/class/
 * section/subject names, grouped per (batch, class, section).
 */
export function useAssignmentGroups(
  db: OfflineDb | null,
  teacherId: string | undefined,
): AssignmentGroup[] | undefined {
  return useLiveData(async () => {
    if (db === null || teacherId === undefined) return undefined;
    const assignments = live(
      (await db.teacher_assignments
        .where("teacher_id")
        .equals(teacherId)
        .toArray()) as AssignmentRow[],
    );
    if (assignments.length === 0) return [];

    const [batches, classes, sections, subjects] = await Promise.all([
      db.batches.toArray(),
      db.classes.toArray(),
      db.sections.toArray(),
      db.subjects.toArray(),
    ]);
    const batchById = new Map(batches.map((row) => [row.id, row]));
    const classById = new Map(classes.map((row) => [row.id, row]));
    const sectionById = new Map(sections.map((row) => [row.id, row]));
    const subjectById = new Map(subjects.map((row) => [row.id, row]));

    const groups = new Map<string, AssignmentGroup>();
    for (const assignment of assignments) {
      const key = `${assignment.batch_id}/${assignment.class_id}/${assignment.section_id}`;
      let group = groups.get(key);
      if (group === undefined) {
        const batch = batchById.get(assignment.batch_id);
        const klass = classById.get(assignment.class_id);
        const section = sectionById.get(assignment.section_id);
        group = {
          key,
          batchName: text(batch?.["name"], "—"),
          batchStatus: text(batch?.["status"], "active"),
          className: text(klass?.["name"], "—"),
          sectionName: text(section?.["name"], "—"),
          subjects: [],
        };
        groups.set(key, group);
      }
      const subject = subjectById.get(assignment.subject_id);
      if (!group.subjects.some((s) => s.id === assignment.subject_id)) {
        group.subjects.push({
          id: assignment.subject_id,
          name: text(subject?.["name"], "—"),
          code: text(subject?.["code"], ""),
        });
      }
    }
    return [...groups.values()].sort((a, b) =>
      `${a.batchName}${a.className}${a.sectionName}`.localeCompare(
        `${b.batchName}${b.className}${b.sectionName}`,
      ),
    );
  }, [db?.name, teacherId]);
}

/** Count of live assignments (drives the offboard confirmation copy). */
export function useAssignmentCount(
  db: OfflineDb | null,
  teacherId: string | undefined,
): number | undefined {
  return useLiveData(async () => {
    if (db === null || teacherId === undefined) return undefined;
    const rows = live(
      (await db.teacher_assignments
        .where("teacher_id")
        .equals(teacherId)
        .toArray()) as AssignmentRow[],
    );
    return rows.length;
  }, [db?.name, teacherId]);
}
