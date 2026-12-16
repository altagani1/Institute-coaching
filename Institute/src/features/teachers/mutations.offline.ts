import { newId } from "@/lib/ids";
import { MUTATION_TYPES } from "@/lib/sync-protocol";
import type { OfflineDb } from "@/offline/db";
import {
  getSyncClient,
  registerMasterTable,
  type MasterCreateArgs,
  type MasterUpdateArgs,
} from "@/offline/register";

import {
  localPhoneToE164,
  performanceNoteSchema,
  qualificationFormSchema,
  teacherProfileSchema,
  type PerformanceNoteInput,
  type QualificationFormInput,
  type TeacherProfileInput,
} from "./schemas";

/**
 * Teachers-module offline write path (07 §4.5, 03 §10.2): profile field
 * edits, qualification rows and performance notes travel as OB
 * `master.update`/`master.create` — the single write path even when online.
 *
 * Deliberately NOT registered here: `teacher_salary_revisions`. Its server
 * config exists (whitelist + admin gate, `handlers/master-tables/teachers.ts`)
 * but salary revisions must move `teachers.monthly_salary_paisa` in the SAME
 * transaction (07 §4.3 "written by the same Server Action"), so the ONLY
 * client path is the `reviseSalary` Server Action — leaving the table off
 * the client whitelist makes a divergent offline enqueue impossible by
 * construction. Teacher CREATION is likewise the online `createTeacher`
 * action (03 §10.2 — employee_no allocation), not an enqueuer.
 */

registerMasterTable("teachers");
registerMasterTable("teacher_qualifications");
registerMasterTable("teacher_performance_notes");

async function enqueueCreate(
  db: OfflineDb,
  args: MasterCreateArgs,
  entityIds: readonly string[],
): Promise<void> {
  await getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterCreate,
    args,
    entityIds,
  });
}

async function enqueueUpdate(
  db: OfflineDb,
  args: MasterUpdateArgs,
  entityIds: readonly string[],
): Promise<void> {
  await getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterUpdate,
    args,
    entityIds,
  });
}

/* -------------------------------------------------------------------------- *
 * teachers — profile field edits (field-level LWW)
 * -------------------------------------------------------------------------- */

/** Form values → wire columns (snake_case, normalized). */
function profileWire(data: Partial<TeacherProfileInput>): Record<string, unknown> {
  return {
    ...(data.fullName !== undefined ? { full_name: data.fullName } : {}),
    ...(data.gender !== undefined ? { gender: data.gender } : {}),
    ...(data.joiningDate !== undefined ? { joining_date: data.joiningDate } : {}),
    ...(data.phone !== undefined
      ? { phone_e164: localPhoneToE164(data.phone) }
      : {}),
    ...(data.address !== undefined
      ? { address: data.address === "" ? null : data.address }
      : {}),
    ...(data.experienceYears !== undefined
      ? {
          experience_years:
            data.experienceYears === "" ? null : Number(data.experienceYears),
        }
      : {}),
    ...(data.cnic !== undefined
      ? { cnic: data.cnic === "" ? null : data.cnic.replace(/\D/g, "") }
      : {}),
  };
}

export interface TeacherProfileEdit {
  teacherId: string;
  /** Mirror row `version` the form was opened against (ADR-6). */
  baseVersion: number;
  changes: Partial<TeacherProfileInput>;
}

export async function enqueueTeacherProfileUpdate(
  db: OfflineDb,
  edit: TeacherProfileEdit,
): Promise<void> {
  const data = teacherProfileSchema.partial().parse(edit.changes);
  const changedFields = profileWire(data);
  if (Object.keys(changedFields).length === 0) return;
  await enqueueUpdate(
    db,
    {
      table: "teachers",
      id: edit.teacherId,
      baseVersion: edit.baseVersion,
      changedFields,
    },
    [edit.teacherId],
  );
}

/* -------------------------------------------------------------------------- *
 * teacher_qualifications
 * -------------------------------------------------------------------------- */

function qualificationWire(
  data: Partial<QualificationFormInput>,
): Record<string, unknown> {
  return {
    ...(data.degree !== undefined ? { degree: data.degree } : {}),
    ...(data.institution !== undefined
      ? { institution: data.institution === "" ? null : data.institution }
      : {}),
    ...(data.yearCompleted !== undefined
      ? {
          year_completed:
            data.yearCompleted === "" ? null : Number(data.yearCompleted),
        }
      : {}),
    ...(data.grade !== undefined
      ? { grade: data.grade === "" ? null : data.grade }
      : {}),
  };
}

export async function enqueueAddQualification(
  db: OfflineDb,
  teacherId: string,
  input: QualificationFormInput,
): Promise<{ qualificationId: string }> {
  const data = qualificationFormSchema.parse(input);
  const qualificationId = newId();
  await enqueueCreate(
    db,
    {
      table: "teacher_qualifications",
      id: qualificationId,
      data: { teacher_id: teacherId, ...qualificationWire(data) },
    },
    // The teacher id rides along: a dead-lettered teacher create parks its
    // qualification rows instead of racing them (poison-chain isolation).
    [qualificationId, teacherId],
  );
  return { qualificationId };
}

export interface QualificationEdit {
  qualificationId: string;
  teacherId: string;
  baseVersion: number;
  changes: Partial<QualificationFormInput>;
}

export async function enqueueUpdateQualification(
  db: OfflineDb,
  edit: QualificationEdit,
): Promise<void> {
  const data = qualificationFormSchema.partial().parse(edit.changes);
  const changedFields = qualificationWire(data);
  if (Object.keys(changedFields).length === 0) return;
  await enqueueUpdate(
    db,
    {
      table: "teacher_qualifications",
      id: edit.qualificationId,
      baseVersion: edit.baseVersion,
      changedFields,
    },
    [edit.qualificationId, edit.teacherId],
  );
}

/* -------------------------------------------------------------------------- *
 * teacher_performance_notes (admin-only — 07 §4.3)
 * -------------------------------------------------------------------------- */

export async function enqueueAddPerformanceNote(
  db: OfflineDb,
  teacherId: string,
  input: PerformanceNoteInput,
): Promise<{ noteId: string }> {
  const data = performanceNoteSchema.parse(input);
  const noteId = newId();
  await enqueueCreate(
    db,
    {
      table: "teacher_performance_notes",
      id: noteId,
      data: {
        teacher_id: teacherId,
        body: data.body,
        rating: data.rating === "" ? null : Number(data.rating),
      },
    },
    [noteId, teacherId],
  );
  return { noteId };
}
