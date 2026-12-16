import type { MirrorRow } from "@/offline/db";

import type { EmploymentStatus } from "./schemas";

/**
 * Typed views over the snake_case Dexie mirror rows (sync-decision §2).
 * READ shapes for the offline hooks/components; write shapes live in
 * `schemas.ts`.
 */

export interface TeacherRow extends MirrorRow {
  employee_no: string | null;
  full_name: string;
  gender: "male" | "female" | "other";
  /** AES-GCM envelope at rest — present ⇒ a CNIC is on file (render masked). */
  cnic_enc: string | null;
  phone_e164: string | null;
  address: string | null;
  /** Civil 'YYYY-MM-DD'. */
  joining_date: string;
  experience_years: number | null;
  /** Integer paisa as a decimal string (admin bucket only). */
  monthly_salary_paisa: string;
  employment_status: EmploymentStatus;
  version: number;
}

export interface QualificationRow extends MirrorRow {
  teacher_id: string;
  degree: string;
  institution: string | null;
  year_completed: number | null;
  grade: string | null;
  version: number;
}

export interface PerformanceNoteRow extends MirrorRow {
  teacher_id: string;
  body: string;
  rating: number | null;
  created_at: string;
  version: number;
}

export interface SalaryRevisionRow extends MirrorRow {
  teacher_id: string;
  /** Civil 'YYYY-MM-DD'. */
  effective_from: string;
  monthly_salary_paisa: string;
  reason: string | null;
  approved_by: string;
  created_at: string;
}

export interface AssignmentRow extends MirrorRow {
  teacher_id: string;
  subject_id: string;
  class_id: string;
  section_id: string;
  batch_id: string;
}

/** One assignments-tab group: a (batch, class, section) with its subjects. */
export interface AssignmentGroup {
  key: string;
  batchName: string;
  batchStatus: string;
  className: string;
  sectionName: string;
  subjects: { id: string; name: string; code: string }[];
}

/** Tenure from `joining_date` to today, both civil strings (07 §4.7). */
export function tenureLabel(joiningDate: string, today: string): string {
  const [jy = 0, jm = 1] = joiningDate.split("-").map(Number);
  const [ty = 0, tm = 1] = today.split("-").map(Number);
  const months = Math.max(0, (ty - jy) * 12 + (tm - jm));
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (months < 1) return "joined this month";
  const parts = [
    ...(years > 0 ? [`${years} yr${years === 1 ? "" : "s"}`] : []),
    ...(rest > 0 ? [`${rest} mo`] : []),
  ];
  return parts.join(" ");
}

/** Fully-masked CNIC placeholder (plaintext never reaches the mirror). */
export const CNIC_MASK = "•••••-•••••••-•";
