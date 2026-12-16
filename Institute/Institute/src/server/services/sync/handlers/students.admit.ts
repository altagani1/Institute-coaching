import type { Prisma } from "@prisma/client";

import { AppError } from "@/lib/errors";
import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import { toRowVersionString } from "@/lib/sync-protocol";
import {
  AdmitStudentArgsSchema,
  STUDENTS_ADMIT,
  STUDENTS_ADMIT_OP_SCHEMA,
} from "@/features/students/schemas";
import {
  blindIndex,
  encryptPii,
  normalizePhonePk,
} from "@/server/crypto/pii";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  assertMasterPermission,
  parseMutationArgs,
} from "@/server/services/sync/handlers/master-shared";
import {
  registerRebaseHandler,
  type RebaseHandler,
} from "@/server/services/sync/handlers/registry";
import { allocateRowVersions, syncCreateStamp } from "@/server/services/sync/stamp";
import {
  allocateBusinessNumber,
  ROLL_SEQUENCE_SPEC,
  rollSequenceKind,
} from "@/server/services/students/numbers";
import { assertEnrollmentTarget } from "@/server/services/students/students.service";

/**
 * `students.admit` — the admission aggregate (07 §3.2 step 5, 08 §1.5): ONE
 * mutation creating student + guardians + student_phones + enrollment +
 * student_subjects (+ optional admission-remark `student_notes` row)
 * atomically, so a rejection never leaves a partial admission. Business
 * numbers are allocated HERE as ack `effects`:
 *
 * - `admissionNo` from the institute-lifetime `admission` sequence;
 * - `rollNo` from the per-(class, section, batch) roll book (created on
 *   demand, seed parity).
 *
 * Rebase semantics (sync-decision §5): re-verify `students:create` against
 * CURRENT permissions; re-check the CNIC blind index against current state —
 * a duplicate rejects deterministically with `STU_DUPLICATE_CNIC` (dead
 * letter carries the whole aggregate; 07 §3.5); verify the (class, section,
 * batch) triple + capacity + subject references; PII is encrypted at rest
 * (`b_form_enc`/`cnic_enc`/`phone_enc` + blind indexes) and NEVER enters the
 * audit payload. Idempotent replay by the client-minted student UUID returns
 * the SAME admission/roll numbers.
 */

const civilToDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

function fieldHlcSeed(
  hlcString: string,
  fields: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([column]) => [column, hlcString]),
  );
}

export const studentsAdmitHandler: RebaseHandler = async (tx, ctx, mutation) => {
  const args = parseMutationArgs(AdmitStudentArgsSchema, mutation.args);
  assertMasterPermission(ctx.tenant.role, "students:create");

  // Idempotent replay by client UUID (ADR-3): tombstoned ids count as seen.
  const existing = await tx.student.findFirst({
    where: { id: args.student.id, deletedAt: {} },
    select: { admissionNo: true },
  });
  if (existing !== null) {
    const enrollment = await tx.enrollment.findFirst({
      where: { id: args.enrollment.id, deletedAt: {} },
      select: { rollNo: true },
    });
    return {
      mutationId: mutation.mutationId,
      status: "applied",
      effects: {
        alreadyExisted: true,
        rowVersions: [],
        ...(existing.admissionNo === null
          ? {}
          : { admissionNo: existing.admissionNo }),
        ...(enrollment?.rollNo == null ? {} : { rollNo: enrollment.rollNo }),
      },
    };
  }

  // Duplicate re-check against CURRENT state via the blind index (07 §3.5).
  const cnicHash =
    args.student.b_form_cnic === undefined
      ? null
      : blindIndex(args.student.b_form_cnic);
  if (cnicHash !== null) {
    const duplicate = await tx.student.findFirst({
      where: { cnicHash },
      select: { id: true },
    });
    if (duplicate !== null) {
      throw new AppError(
        "STU_DUPLICATE_CNIC",
        "A student with this CNIC / B-Form already exists — merge or discard this admission.",
        409,
        { details: { existingStudentId: duplicate.id } },
      );
    }
  }

  // Structure references + capacity, re-checked against CURRENT state with
  // the SAME rules as the online enrollment actions (03 §1.3 one domain
  // logic): section belongs to class, batch is active, section has room.
  const { class_id, section_id, batch_id } = args.enrollment;
  await assertEnrollmentTarget(tx, {
    classId: class_id,
    sectionId: section_id,
    batchId: batch_id,
  });

  // Subject references.
  const subjectIds = args.subjects.map((s) => s.subject_id);
  if (subjectIds.length > 0) {
    const found = await tx.subject.count({ where: { id: { in: subjectIds } } });
    if (found !== subjectIds.length) {
      throw new AppError(
        "SUB_NOT_FOUND",
        "One of the selected subjects no longer exists.",
        404,
      );
    }
  }

  // Business numbers (ADR-3) — allocated only after every check passed.
  const admissionNo = await allocateBusinessNumber(
    tx,
    ctx.tenant.instituteId,
    "admission",
  );
  const rollNo = await allocateBusinessNumber(
    tx,
    ctx.tenant.instituteId,
    rollSequenceKind(class_id, section_id, batch_id),
    ROLL_SEQUENCE_SPEC,
  );

  const phones = args.guardians.flatMap((guardian) =>
    guardian.phones.map((phone) => ({ guardianId: guardian.id, ...phone })),
  );
  const rowCount = 2 + args.guardians.length + phones.length + args.subjects.length;
  const rowVersions = await allocateRowVersions(
    tx,
    ctx.tenant.instituteId,
    rowCount,
  );
  let versionIndex = 0;
  const nextStamp = () => {
    const rowVersion = rowVersions[versionIndex];
    versionIndex += 1;
    if (rowVersion === undefined) {
      throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
    }
    return syncCreateStamp({
      rowVersion,
      hlc: ctx.clampedHlc,
      actor: ctx.tenant.userId,
    });
  };
  const hlcString = encodeHlc(ctx.clampedHlc);
  const appliedRowVersions = rowVersions.map(toRowVersionString);

  // 1. Student (PII encrypted at rest; admission_no now official).
  await tx.student.create({
    data: {
      id: args.student.id,
      admissionNo,
      fullName: args.student.full_name,
      fatherName: args.student.father_name ?? null,
      gender: args.student.gender,
      dateOfBirth:
        args.student.date_of_birth === undefined
          ? null
          : civilToDbDate(args.student.date_of_birth),
      bFormEnc:
        args.student.b_form_cnic === undefined
          ? null
          : encryptPii(args.student.b_form_cnic),
      cnicHash,
      address: args.student.address ?? null,
      city: args.student.city ?? null,
      admissionDate: civilToDbDate(args.student.admission_date),
      status: "active",
      emergencyNotes: args.student.emergency_notes ?? null,
      ...nextStamp(),
      fieldHlc: fieldHlcSeed(hlcString, {
        full_name: args.student.full_name,
        father_name: args.student.father_name,
        gender: args.student.gender,
        date_of_birth: args.student.date_of_birth,
        b_form_cnic: args.student.b_form_cnic,
        address: args.student.address,
        city: args.student.city,
        admission_date: args.student.admission_date,
        emergency_notes: args.student.emergency_notes,
      }),
    } as Prisma.StudentUncheckedCreateInput,
  });

  // 2. Guardians.
  for (const guardian of args.guardians) {
    await tx.guardian.create({
      data: {
        id: guardian.id,
        studentId: args.student.id,
        fullName: guardian.full_name,
        relationship: guardian.relationship,
        cnicEnc: guardian.cnic === undefined ? null : encryptPii(guardian.cnic),
        cnicHash: guardian.cnic === undefined ? null : blindIndex(guardian.cnic),
        occupation: guardian.occupation ?? null,
        isPrimary: guardian.is_primary,
        isEmergencyContact: guardian.is_emergency_contact,
        ...nextStamp(),
        fieldHlc: fieldHlcSeed(hlcString, {
          full_name: guardian.full_name,
          relationship: guardian.relationship,
          cnic: guardian.cnic,
          occupation: guardian.occupation,
          is_emergency_contact: guardian.is_emergency_contact,
        }),
      } as Prisma.GuardianUncheckedCreateInput,
    });
  }

  // 3. Phones (E.164 at rest, last-4 in the clear for search).
  for (const phone of phones) {
    const e164 = normalizePhonePk(phone.phone);
    await tx.studentPhone.create({
      data: {
        id: phone.id,
        studentId: args.student.id,
        guardianId: phone.guardianId,
        phoneEnc: encryptPii(e164),
        phoneHash: blindIndex(e164),
        phoneLast4: e164.slice(-4),
        label: phone.label ?? null,
        isPrimary: phone.is_primary,
        smsEnabled: phone.sms_enabled,
        ...nextStamp(),
        fieldHlc: fieldHlcSeed(hlcString, {
          phone_e164: phone.phone,
          label: phone.label,
          sms_enabled: phone.sms_enabled,
        }),
      } as Prisma.StudentPhoneUncheckedCreateInput,
    });
  }

  // 4. Enrollment (roll number allocated above; one-active unique backstops).
  await tx.enrollment.create({
    data: {
      id: args.enrollment.id,
      studentId: args.student.id,
      classId: class_id,
      sectionId: section_id,
      batchId: batch_id,
      rollNo,
      status: "active",
      enrolledOn: civilToDbDate(args.enrollment.enrolled_on),
      ...nextStamp(),
      fieldHlc: fieldHlcSeed(hlcString, {
        enrolled_on: args.enrollment.enrolled_on,
      }),
    } as Prisma.EnrollmentUncheckedCreateInput,
  });

  // 5. Subject choices.
  for (const subject of args.subjects) {
    await tx.studentSubject.create({
      data: {
        id: subject.id,
        enrollmentId: args.enrollment.id,
        subjectId: subject.subject_id,
        ...nextStamp(),
      } as Prisma.StudentSubjectUncheckedCreateInput,
    });
  }

  // 6. Admission remarks ride the aggregate → student_notes row (07 §3.3).
  if (args.note !== undefined) {
    await tx.studentNote.create({
      data: {
        id: newId(),
        studentId: args.student.id,
        body: args.note,
        createdBy: ctx.tenant.userId,
        updatedBy: ctx.tenant.userId,
      } as Prisma.StudentNoteUncheckedCreateInput,
    });
  }

  // Audit: masked payload only — no CNIC, no phone numbers (04 §5).
  await writeAudit(tx, ctx.tenant, {
    action: "students.student.admitted",
    entityType: "student",
    entityId: args.student.id,
    after: {
      admission_no: admissionNo,
      roll_no: rollNo,
      full_name: args.student.full_name,
      class_id,
      section_id,
      batch_id,
      guardians: args.guardians.length,
      phones: phones.length,
      subjects: args.subjects.length,
    },
    source: "sync",
  });

  return {
    mutationId: mutation.mutationId,
    status: "applied",
    effects: { admissionNo, rollNo, rowVersions: appliedRowVersions },
  };
};

registerRebaseHandler(STUDENTS_ADMIT, {
  handler: studentsAdmitHandler,
  opSchemas: [STUDENTS_ADMIT_OP_SCHEMA],
});
