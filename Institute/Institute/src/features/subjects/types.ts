import type { MirrorRow } from "@/offline/db";

/** Typed views over the snake_case Dexie mirror rows (subjects module). */

export interface SubjectRow extends MirrorRow {
  name: string;
  code: string;
  version: number;
}

export interface TeacherRow extends MirrorRow {
  full_name: string;
  employment_status: string;
}

export interface ClassRow extends MirrorRow {
  name: string;
  level_order: number;
}

export interface SectionRow extends MirrorRow {
  class_id: string;
  name: string;
}

export interface BatchRow extends MirrorRow {
  academic_session_id: string;
  name: string;
  status: "active" | "closed";
}

export interface AssignmentRow extends MirrorRow {
  teacher_id: string;
  subject_id: string;
  class_id: string;
  section_id: string;
  batch_id: string;
}

/** One assignment resolved with display names (matrix chips). */
export interface AssignmentView {
  assignment: AssignmentRow;
  teacherName: string;
  className: string;
  sectionName: string;
}

/** One subject row of the assignment matrix for the selected batch. */
export interface SubjectAssignmentsRow {
  subject: SubjectRow;
  assignments: AssignmentView[];
}
