"use client";

import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import type {
  AssignmentRow,
  BatchRow,
  ClassRow,
  ClassStructureRow,
  EnrollmentRow,
  ScheduleRow,
  SectionRow,
  SessionRow,
  SubjectRow,
  TeacherRow,
} from "../types";

/**
 * Classes-module Dexie read hooks (06 §6.1 — the hook layer owns index
 * choices; components never import `src/offline/db.ts` directly). Every hook
 * returns `undefined` while the first live query resolves (skeleton state)
 * and filters tombstones (`deleted_at` rows stay in the mirror).
 */

function live<T extends { deleted_at?: string | null }>(rows: T[]): T[] {
  return rows.filter((row) => row.deleted_at == null);
}

/** The mounted offline scope, or `null` (SSR / non-sync session). */
export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

export function useSessions(db: OfflineDb | null): SessionRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.academic_sessions.toArray()) as SessionRow[]);
    return rows.sort((a, b) => (a.start_date < b.start_date ? 1 : -1));
  }, [db?.name]);
}

export function useBatches(db: OfflineDb | null): BatchRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.batches.toArray()) as BatchRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

export function useClasses(db: OfflineDb | null): ClassRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.classes.toArray()) as ClassRow[]);
    return rows.sort((a, b) => a.level_order - b.level_order);
  }, [db?.name]);
}

export function useSections(db: OfflineDb | null): SectionRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.sections.toArray()) as SectionRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

/**
 * The default batch for pickers: the current session's active batch, falling
 * back to any active batch (07 §1.1 — `is_current` is single-valued).
 */
export function useCurrentBatchId(db: OfflineDb | null): string | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const sessions = live(
      (await db.academic_sessions.toArray()) as SessionRow[],
    );
    const batches = live((await db.batches.toArray()) as BatchRow[]);
    const currentSession = sessions.find((session) => session.is_current);
    const inCurrent = batches.find(
      (batch) =>
        batch.status === "active" &&
        currentSession !== undefined &&
        batch.academic_session_id === currentSession.id,
    );
    return (
      inCurrent?.id ?? batches.find((batch) => batch.status === "active")?.id
    );
  }, [db?.name]);
}

/**
 * The /classes structure rows: classes ordered by `level_order`, sections
 * inline with live enrolled counts for the selected batch and the 07 §1.7
 * advisory over-capacity flag.
 */
export function useClassStructure(
  db: OfflineDb | null,
  batchId: string | undefined,
): ClassStructureRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const [classesRaw, sectionsRaw, enrollmentsRaw] = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
      db.enrollments.toArray(),
    ]);
    const classes = classesRaw as ClassRow[];
    const sections = sectionsRaw as SectionRow[];
    const enrollments = enrollmentsRaw as EnrollmentRow[];
    const counts = new Map<string, number>();
    for (const enrollment of live(enrollments)) {
      if (enrollment.status !== "active") continue;
      if (batchId !== undefined && enrollment.batch_id !== batchId) continue;
      const key = `${enrollment.class_id}/${enrollment.section_id}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const liveSections = live(sections);
    return live(classes)
      .sort((a, b) => a.level_order - b.level_order || a.name.localeCompare(b.name))
      .map((klass) => {
        const summaries = liveSections
          .filter((section) => section.class_id === klass.id)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((section) => {
            const enrolled = counts.get(`${klass.id}/${section.id}`) ?? 0;
            return {
              section,
              enrolled,
              overCapacity: enrolled > section.capacity,
            };
          });
        return {
          id: klass.id,
          klass,
          sections: summaries,
          totalEnrolled: summaries.reduce((sum, s) => sum + s.enrolled, 0),
          totalCapacity: summaries.reduce(
            (sum, s) => sum + s.section.capacity,
            0,
          ),
          ...(klass._pending === true ? { _pending: true } : {}),
        };
      });
  }, [db?.name, batchId]);
}

/** Timetable slots for a batch (view is offline; edits are online SAs). */
export function useSchedules(
  db: OfflineDb | null,
  batchId: string | undefined,
): ScheduleRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || batchId === undefined) return undefined;
    const rows = live((await db.class_schedules.toArray()) as ScheduleRow[]);
    return rows.filter((row) => row.batch_id === batchId);
  }, [db?.name, batchId]);
}

/** Subject catalog from the mirror (pickers). */
export function useSubjectRows(db: OfflineDb | null): SubjectRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.subjects.toArray()) as SubjectRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

/** Active teachers from the mirror (pickers, weekly view). */
export function useTeacherRows(db: OfflineDb | null): TeacherRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.teachers.toArray()) as TeacherRow[]);
    return rows
      .filter((row) => row.employment_status === "active")
      .sort((a, b) => a.full_name.localeCompare(b.full_name));
  }, [db?.name]);
}

/** Live teacher assignments for a batch (assignment hints in the builder). */
export function useAssignmentRows(
  db: OfflineDb | null,
  batchId: string | undefined,
): AssignmentRow[] | undefined {
  return useLiveData(async () => {
    if (db === null || batchId === undefined) return undefined;
    const rows = live(
      (await db.teacher_assignments.toArray()) as AssignmentRow[],
    );
    return rows.filter((row) => row.batch_id === batchId);
  }, [db?.name, batchId]);
}
