import type { MirrorRow } from "@/offline/db";

/**
 * Typed READ views over the snake_case Dexie mirror rows (sync-decision §2).
 * PII columns arrive as ciphertext (`*_enc`) — never render them; the only
 * display-safe derivative is `phone_last4`. Write shapes live in schemas.ts.
 */

export type StudentStatus = "active" | "inactive" | "alumni";

export interface StudentRow extends MirrorRow {
  admission_no: string | null;
  full_name: string;
  father_name: string | null;
  gender: string;
  /** Civil 'YYYY-MM-DD'. */
  date_of_birth: string | null;
  address: string | null;
  city: string | null;
  admission_date: string;
  status: StudentStatus;
  emergency_notes: string | null;
  b_form_enc?: string | null;
  version?: number;
  /** Local display alias until the admission ack lands (`PRV-…`). */
  _provisional_no?: string;
}

export interface GuardianRow extends MirrorRow {
  student_id: string;
  full_name: string;
  relationship: string;
  occupation: string | null;
  is_primary: boolean;
  is_emergency_contact: boolean;
  cnic_enc?: string | null;
  version?: number;
}

export interface StudentPhoneRow extends MirrorRow {
  student_id: string;
  guardian_id: string | null;
  phone_last4: string;
  label: string | null;
  is_primary: boolean;
  sms_enabled: boolean;
  version?: number;
}

export type EnrollmentStatus =
  | "active"
  | "transferred"
  | "promoted"
  | "completed"
  | "withdrawn"
  | "struck_off";

export interface StudentEnrollmentRow extends MirrorRow {
  student_id: string;
  class_id: string;
  section_id: string;
  batch_id: string;
  roll_no: string | null;
  status: EnrollmentStatus;
  /** Civil 'YYYY-MM-DD'. */
  enrolled_on: string;
  ended_on: string | null;
  end_reason: string | null;
  version?: number;
}

export interface StudentSubjectRow extends MirrorRow {
  enrollment_id: string;
  subject_id: string;
}

/** Flattened list-row shape for the students DataTable. */
export interface StudentListRow {
  id: string;
  name: string;
  fatherName: string;
  /** Official admission no, or the provisional `PRV-…` alias, or "". */
  admission: string;
  provisional: boolean;
  groupLabel: string;
  rollNo: string;
  phoneLast4: string;
  status: StudentStatus;
  _pending?: boolean;
  enrollment?: StudentEnrollmentRow;
}

/** Everything the profile page reads for one student. */
export interface StudentBundle {
  student: StudentRow | undefined;
  guardians: GuardianRow[];
  phones: StudentPhoneRow[];
  enrollments: StudentEnrollmentRow[];
  /** Subject rows of the ACTIVE enrollment. */
  activeSubjects: StudentSubjectRow[];
}
