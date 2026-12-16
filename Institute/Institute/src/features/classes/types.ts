import type { MirrorRow } from "@/offline/db";

/**
 * Typed views over the snake_case Dexie mirror rows (sync-decision §2 — the
 * mirror uses Postgres column names verbatim). These are READ shapes for the
 * offline hooks/components; write shapes live in `schemas.ts`.
 */

export interface ClassRow extends MirrorRow {
  name: string;
  level_order: number;
  version: number;
}

export interface SectionRow extends MirrorRow {
  class_id: string;
  name: string;
  capacity: number;
  version: number;
}

export interface SessionRow extends MirrorRow {
  name: string;
  /** Civil 'YYYY-MM-DD'. */
  start_date: string;
  end_date: string;
  is_current: boolean;
  version: number;
}

export type BatchStatus = "active" | "closed";

export interface BatchRow extends MirrorRow {
  academic_session_id: string;
  name: string;
  status: BatchStatus;
  version: number;
}

export interface ScheduleRow extends MirrorRow {
  class_id: string;
  section_id: string;
  batch_id: string;
  subject_id: string;
  teacher_id: string | null;
  day_of_week: number;
  /** Wire form of a `time` column: ISO instant on 1970-01-01. */
  start_time: string;
  end_time: string;
  room: string | null;
}

export interface EnrollmentRow extends MirrorRow {
  student_id: string;
  class_id: string;
  section_id: string;
  batch_id: string;
  status: string;
}

/** A section joined with its live enrolled count for the selected batch. */
export interface SectionSummary {
  section: SectionRow;
  enrolled: number;
  /** 07 §1.7 — capacity is advisory; overflow surfaces a warning, not a block. */
  overCapacity: boolean;
}

/** One row of the /classes structure table. */
export interface ClassStructureRow {
  id: string;
  klass: ClassRow;
  sections: SectionSummary[];
  totalEnrolled: number;
  totalCapacity: number;
  _pending?: boolean;
}

export interface SubjectRow extends MirrorRow {
  name: string;
  code: string;
  version: number;
}

export interface TeacherRow extends MirrorRow {
  full_name: string;
  employment_status: string;
}

export interface AssignmentRow extends MirrorRow {
  teacher_id: string;
  subject_id: string;
  class_id: string;
  section_id: string;
  batch_id: string;
}

/** Wire time (`1970-01-01T08:00:00.000Z`) → `HH:MM` for display/forms. */
export function wireTimeToClock(value: string): string {
  const match = /T(\d{2}:\d{2})/.exec(value);
  return match?.[1] ?? value.slice(0, 5);
}

/** `HH:MM` → minutes since midnight (grid ordering). */
export function clockToMinutes(value: string): number {
  const [h = "0", m = "0"] = value.split(":");
  return Number(h) * 60 + Number(m);
}
