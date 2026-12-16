import type { Prisma } from "@prisma/client";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  addStudentNoteSchema,
  changeEnrollmentSchema,
  deactivateStudentSchema,
  deleteStudentSchema,
  setPrimaryGuardianSchema,
  setPrimaryPhoneSchema,
  type AddStudentNoteInput,
  type ChangeEnrollmentInput,
  type DeactivateStudentInput,
  type DeleteStudentInput,
  type SetPrimaryGuardianInput,
  type SetPrimaryPhoneInput,
} from "@/features/students/schemas";
import { forbiddenError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import { decryptPii } from "@/server/crypto/pii";
import { loadTeacherScope } from "@/server/dal/teacher-scope";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit";
import {
  allocateBusinessNumber,
  ROLL_SEQUENCE_SPEC,
  rollSequenceKind,
} from "@/server/services/students/numbers";
import {
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Students services — the ONLINE-ONLY intents of 03 §10.2 (`changeEnrollment`,
 * `setStudentStatus`/deactivate, `deleteStudent`, `addStudentNote`) plus the
 * primary-contact switches (atomic demote+promote the generic `master.*`
 * path cannot express) and the online reads behind the notes/documents/PII
 * Route Handlers. Offline-capable intents (admission, profile edits) have NO
 * server action here — they arrive exclusively through the sync push
 * handlers (single write path, 05 §5.2).
 *
 * Every write: authz → business rules against current state → domain write +
 * `stamp.ts` sync columns in ONE transaction → audit row in the same
 * transaction. Enrollment rows follow the 07 §3.2 state machine — terminal
 * rows are immutable history; the one-active partial unique is the backstop.
 */

const civilToDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/**
 * ADR-5 base-permission gate. Deliberately NOT `@/server/dal/context` — that
 * module pulls the Auth.js session stack, and this service also runs under
 * the sync rebase path (no request context, itest-importable).
 */
function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

/* -------------------------------------------------------------------------- *
 * Shared guards
 * -------------------------------------------------------------------------- */

async function requireStudent(
  tx: TenantTransaction,
  studentId: string,
): Promise<{ id: string; status: string; fullName: string }> {
  const student = await tx.student.findFirst({
    where: { id: studentId },
    select: { id: true, status: true, fullName: true },
  });
  if (student === null) {
    throw notFoundError("STU_NOT_FOUND", "Student not found.");
  }
  return student;
}

export interface EnrollmentTarget {
  classId: string;
  sectionId: string;
  batchId: string;
}

/**
 * Validate an enrollment target triple against CURRENT state: the section
 * must belong to the class, the batch must be active, and the section must
 * have room. Shared by the `students.admit` rebase handler and the online
 * enrollment actions so both write paths enforce identical rules (03 §1.3).
 */
export async function assertEnrollmentTarget(
  tx: TenantTransaction,
  target: EnrollmentTarget,
): Promise<void> {
  const section = await tx.section.findFirst({
    where: { id: target.sectionId, classId: target.classId },
    select: { capacity: true },
  });
  if (section === null) {
    throw new AppError(
      "CLS_NOT_FOUND",
      "The selected class/section no longer exists.",
      404,
    );
  }
  const batch = await tx.batch.findFirst({
    where: { id: target.batchId },
    select: { status: true },
  });
  if (batch === null) {
    throw new AppError("CLS_NOT_FOUND", "The selected batch no longer exists.", 404);
  }
  if (batch.status !== "active") {
    throw new AppError(
      "STU_BATCH_CLOSED",
      "The selected batch is closed — enroll into an active batch.",
      409,
    );
  }
  const enrolled = await tx.enrollment.count({
    where: {
      classId: target.classId,
      sectionId: target.sectionId,
      batchId: target.batchId,
      status: "active",
    },
  });
  if (enrolled >= section.capacity) {
    throw new AppError(
      "CLS_CAPACITY_EXCEEDED",
      `The section is full (${enrolled}/${section.capacity}).`,
      409,
      { details: { capacity: section.capacity, enrolled } },
    );
  }
}

/**
 * Teacher reads are DAL-scoped via `teacher_assignments` (ADR-5 "(own)"):
 * the student's active enrollment group must be assigned to the teacher.
 */
async function assertTeacherCanReadStudent(
  tx: TenantTransaction,
  ctx: TenantContext,
  studentId: string,
): Promise<void> {
  if (ctx.role !== "teacher") return;
  const scope = await loadTeacherScope(tx, ctx.userId);
  const active = await tx.enrollment.findFirst({
    where: { studentId, status: "active" },
    select: { classId: true, sectionId: true, batchId: true },
  });
  const inScope =
    active !== null &&
    scope.groups.some(
      (group) =>
        group.classId === active.classId &&
        group.sectionId === active.sectionId &&
        group.batchId === active.batchId,
    );
  if (!inScope) {
    throw new AppError(
      "PERM_FORBIDDEN",
      "This student is outside your assigned groups.",
      403,
    );
  }
}

/* -------------------------------------------------------------------------- *
 * changeEnrollment — transfer / promote / re-admit (07 §3.2 state machine)
 * -------------------------------------------------------------------------- */

export interface ChangedEnrollment {
  enrollmentId: string;
  rollNo: string;
  endedStatus: "transferred" | "promoted" | null;
}

export async function changeEnrollment(
  ctx: TenantContext,
  rawInput: ChangeEnrollmentInput,
): Promise<ChangedEnrollment> {
  requirePermission(ctx, "students:update");
  const input = changeEnrollmentSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const student = await requireStudent(tx, input.studentId);
    const active = await tx.enrollment.findFirst({
      where: { studentId: input.studentId, status: "active" },
      select: { id: true, classId: true, sectionId: true, batchId: true },
    });

    if (
      active !== null &&
      active.classId === input.classId &&
      active.sectionId === input.sectionId &&
      active.batchId === input.batchId
    ) {
      throw new AppError(
        "VAL_INVALID_INPUT",
        "The student is already enrolled in that class, section and batch.",
        400,
      );
    }

    await assertEnrollmentTarget(tx, input);

    const rollNo = await allocateBusinessNumber(
      tx,
      ctx.instituteId,
      rollSequenceKind(input.classId, input.sectionId, input.batchId),
      ROLL_SEQUENCE_SPEC,
    );

    const carriedSubjects =
      active === null
        ? []
        : await tx.studentSubject.findMany({
            where: { enrollmentId: active.id },
            select: { subjectId: true },
          });

    // old row (terminal) + new row + carried subjects + student status flip.
    const flipStudent = student.status !== "active";
    const total =
      (active === null ? 0 : 1) + 1 + carriedSubjects.length + (flipStudent ? 1 : 0);
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, total);
    let i = 0;
    const nextVersion = (): bigint => {
      const value = rowVersions[i];
      i += 1;
      if (value === undefined) {
        throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
      }
      return value;
    };

    const endedStatus =
      active === null ? null : input.kind === "promote" ? "promoted" : "transferred";
    if (active !== null && endedStatus !== null) {
      await tx.enrollment.update({
        where: { id: active.id },
        data: {
          status: endedStatus,
          endedOn: civilToDbDate(input.effectiveOn),
          endReason: input.reason ?? input.kind,
          ...syncUpdateStamp({
            rowVersion: nextVersion(),
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }

    const enrollmentId = newId();
    await tx.enrollment.create({
      data: {
        id: enrollmentId,
        studentId: input.studentId,
        classId: input.classId,
        sectionId: input.sectionId,
        batchId: input.batchId,
        rollNo,
        status: "active",
        enrolledOn: civilToDbDate(input.effectiveOn),
        ...syncCreateStamp({
          rowVersion: nextVersion(),
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.EnrollmentUncheckedCreateInput,
    });

    for (const subject of carriedSubjects) {
      await tx.studentSubject.create({
        data: {
          id: newId(),
          enrollmentId,
          subjectId: subject.subjectId,
          ...syncCreateStamp({
            rowVersion: nextVersion(),
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        } as Prisma.StudentSubjectUncheckedCreateInput,
      });
    }

    if (flipStudent) {
      await tx.student.update({
        where: { id: input.studentId },
        data: {
          status: "active",
          ...syncUpdateStamp({
            rowVersion: nextVersion(),
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }

    await writeAudit(tx, ctx, {
      action:
        endedStatus === null
          ? "students.enrollment.readmitted"
          : endedStatus === "promoted"
            ? "students.enrollment.promoted"
            : "students.enrollment.transferred",
      entityType: "enrollment",
      entityId: enrollmentId,
      before: active ?? undefined,
      after: {
        class_id: input.classId,
        section_id: input.sectionId,
        batch_id: input.batchId,
        roll_no: rollNo,
        effective_on: input.effectiveOn,
      },
    });

    return { enrollmentId, rollNo, endedStatus };
  });
}

/* -------------------------------------------------------------------------- *
 * deactivateStudent — active → withdrawn; student → inactive (07 §3.2)
 * -------------------------------------------------------------------------- */

export async function deactivateStudent(
  ctx: TenantContext,
  rawInput: DeactivateStudentInput,
): Promise<{ studentId: string }> {
  requirePermission(ctx, "students:update");
  const input = deactivateStudentSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    await requireStudent(tx, input.studentId);
    const active = await tx.enrollment.findFirst({
      where: { studentId: input.studentId, status: "active" },
      select: { id: true },
    });
    if (active === null) {
      throw new AppError(
        "STU_NOT_ACTIVE",
        "The student has no active enrollment to withdraw.",
        409,
      );
    }

    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 2);
    const [enrollmentVersion, studentVersion] = rowVersions;
    if (enrollmentVersion === undefined || studentVersion === undefined) {
      throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
    }

    await tx.enrollment.update({
      where: { id: active.id },
      data: {
        status: "withdrawn",
        endedOn: civilToDbDate(input.endedOn),
        endReason: input.reason,
        ...syncUpdateStamp({
          rowVersion: enrollmentVersion,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    await tx.student.update({
      where: { id: input.studentId },
      data: {
        status: "inactive",
        ...syncUpdateStamp({
          rowVersion: studentVersion,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "students.enrollment.withdrawn",
      entityType: "enrollment",
      entityId: active.id,
      after: {
        reason: input.reason,
        ended_on: input.endedOn,
      },
    });

    return { studentId: input.studentId };
  });
}

/* -------------------------------------------------------------------------- *
 * deleteStudent — admin-only soft delete of a mistaken record (03 §10.2)
 * -------------------------------------------------------------------------- */

export async function deleteStudent(
  ctx: TenantContext,
  rawInput: DeleteStudentInput,
): Promise<{ studentId: string }> {
  requirePermission(ctx, "students:delete");
  const input = deleteStudentSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const student = await requireStudent(tx, input.studentId);

    const unsettled = await tx.feeInvoice.count({
      where: {
        studentId: input.studentId,
        status: { in: ["issued", "partially_paid"] },
      },
    });
    if (unsettled > 0) {
      throw new AppError(
        "STU_HAS_UNSETTLED_FEES",
        "The student has unsettled fee invoices — settle or cancel them first.",
        409,
        { details: { unsettledInvoices: unsettled } },
      );
    }

    const [guardians, phones, enrollments] = await Promise.all([
      tx.guardian.findMany({
        where: { studentId: input.studentId },
        select: { id: true },
      }),
      tx.studentPhone.findMany({
        where: { studentId: input.studentId },
        select: { id: true },
      }),
      tx.enrollment.findMany({
        where: { studentId: input.studentId },
        select: { id: true },
      }),
    ]);
    const subjects = await tx.studentSubject.findMany({
      where: { enrollmentId: { in: enrollments.map((e) => e.id) } },
      select: { id: true },
    });

    const now = new Date();
    const targets: { delegate: "student" | "guardian" | "studentPhone" | "enrollment" | "studentSubject"; id: string }[] = [
      { delegate: "student", id: student.id },
      ...guardians.map(({ id }) => ({ delegate: "guardian" as const, id })),
      ...phones.map(({ id }) => ({ delegate: "studentPhone" as const, id })),
      ...enrollments.map(({ id }) => ({ delegate: "enrollment" as const, id })),
      ...subjects.map(({ id }) => ({ delegate: "studentSubject" as const, id })),
    ];
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      targets.length,
    );

    for (const [index, target] of targets.entries()) {
      const rowVersion = rowVersions[index];
      if (rowVersion === undefined) {
        throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
      }
      const data = {
        deletedAt: now,
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(now), actor: ctx.userId }),
      };
      // Tombstones ship through pull like any change (sync protocol).
      switch (target.delegate) {
        case "student":
          await tx.student.update({ where: { id: target.id }, data });
          break;
        case "guardian":
          await tx.guardian.update({ where: { id: target.id }, data });
          break;
        case "studentPhone":
          await tx.studentPhone.update({ where: { id: target.id }, data });
          break;
        case "enrollment":
          await tx.enrollment.update({ where: { id: target.id }, data });
          break;
        case "studentSubject":
          await tx.studentSubject.update({ where: { id: target.id }, data });
          break;
      }
    }

    await writeAudit(tx, ctx, {
      action: "students.student.deleted",
      entityType: "student",
      entityId: student.id,
      before: { full_name: student.fullName },
    });

    return { studentId: student.id };
  });
}

/* -------------------------------------------------------------------------- *
 * Notes (category O — online-only, 07 §3.3)
 * -------------------------------------------------------------------------- */

export interface StudentNoteView {
  id: string;
  body: string;
  isPinned: boolean;
  createdAt: string;
  authorName: string | null;
}

export async function addStudentNote(
  ctx: TenantContext,
  rawInput: AddStudentNoteInput,
): Promise<StudentNoteView> {
  requirePermission(ctx, "students:update");
  const input = addStudentNoteSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    await requireStudent(tx, input.studentId);
    const id = newId();
    const note = await tx.studentNote.create({
      data: {
        id,
        studentId: input.studentId,
        body: input.body,
        isPinned: input.isPinned ?? false,
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      } as Prisma.StudentNoteUncheckedCreateInput,
      select: { id: true, body: true, isPinned: true, createdAt: true },
    });
    await writeAudit(tx, ctx, {
      action: "students.note.created",
      entityType: "student_note",
      entityId: id,
      after: { student_id: input.studentId },
    });
    const author = await tx.user.findFirst({
      where: { id: ctx.userId },
      select: { fullName: true },
    });
    return {
      id: note.id,
      body: note.body,
      isPinned: note.isPinned,
      createdAt: note.createdAt.toISOString(),
      authorName: author?.fullName ?? null,
    };
  });
}

export async function listStudentNotes(
  ctx: TenantContext,
  studentId: string,
): Promise<StudentNoteView[]> {
  requirePermission(ctx, "students:read");
  return withTenantTransaction(ctx, async (tx) => {
    await requireStudent(tx, studentId);
    await assertTeacherCanReadStudent(tx, ctx, studentId);
    const notes = await tx.studentNote.findMany({
      where: { studentId },
      orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
      take: 100,
      select: {
        id: true,
        body: true,
        isPinned: true,
        createdAt: true,
        createdBy: true,
      },
    });
    const authorIds = [
      ...new Set(notes.map((n) => n.createdBy).filter((v): v is string => v !== null)),
    ];
    const authors = await tx.user.findMany({
      where: { id: { in: authorIds } },
      select: { id: true, fullName: true },
    });
    const nameById = new Map(authors.map((a) => [a.id, a.fullName]));
    return notes.map((note) => ({
      id: note.id,
      body: note.body,
      isPinned: note.isPinned,
      createdAt: note.createdAt.toISOString(),
      authorName:
        note.createdBy === null ? null : (nameById.get(note.createdBy) ?? null),
    }));
  });
}

/* -------------------------------------------------------------------------- *
 * Documents (placeholder read — storage upload lands with the files stage)
 * -------------------------------------------------------------------------- */

export interface StudentDocumentView {
  id: string;
  kind: string;
  title: string;
  createdAt: string;
  originalName: string | null;
}

export async function listStudentDocuments(
  ctx: TenantContext,
  studentId: string,
): Promise<StudentDocumentView[]> {
  requirePermission(ctx, "students:read");
  return withTenantTransaction(ctx, async (tx) => {
    await requireStudent(tx, studentId);
    await assertTeacherCanReadStudent(tx, ctx, studentId);
    const documents = await tx.studentDocument.findMany({
      where: { studentId },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: {
        id: true,
        kind: true,
        title: true,
        createdAt: true,
        file: { select: { originalName: true } },
      },
    });
    return documents.map((doc) => ({
      id: doc.id,
      kind: doc.kind,
      title: doc.title,
      createdAt: doc.createdAt.toISOString(),
      originalName: doc.file?.originalName ?? null,
    }));
  });
}

/* -------------------------------------------------------------------------- *
 * PII reveal (masked-by-default UI; every reveal is audited)
 * -------------------------------------------------------------------------- */

export interface StudentPiiView {
  bFormCnic: string | null;
  guardians: { id: string; cnic: string | null }[];
  phones: { id: string; phone: string | null }[];
}

export async function revealStudentPii(
  ctx: TenantContext,
  studentId: string,
): Promise<StudentPiiView> {
  // Reveal rides `students:update` (admin + receptionist; teachers never).
  requirePermission(ctx, "students:update");
  return withTenantTransaction(ctx, async (tx) => {
    const student = await tx.student.findFirst({
      where: { id: studentId },
      select: { id: true, bFormEnc: true, cnicEnc: true },
    });
    if (student === null) {
      throw notFoundError("STU_NOT_FOUND", "Student not found.");
    }
    const [guardians, phones] = await Promise.all([
      tx.guardian.findMany({
        where: { studentId },
        select: { id: true, cnicEnc: true },
      }),
      tx.studentPhone.findMany({
        where: { studentId },
        select: { id: true, phoneEnc: true },
      }),
    ]);

    await writeAudit(tx, ctx, {
      action: "students.student.pii_revealed",
      entityType: "student",
      entityId: studentId,
    });

    const decrypt = (envelope: string | null): string | null =>
      envelope === null ? null : decryptPii(envelope);
    return {
      bFormCnic: decrypt(student.bFormEnc ?? student.cnicEnc),
      guardians: guardians.map((g) => ({ id: g.id, cnic: decrypt(g.cnicEnc) })),
      phones: phones.map((p) => ({ id: p.id, phone: decrypt(p.phoneEnc) })),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Primary-contact switches (atomic demote+promote; partial uniques)
 * -------------------------------------------------------------------------- */

export async function setPrimaryGuardian(
  ctx: TenantContext,
  rawInput: SetPrimaryGuardianInput,
): Promise<{ guardianId: string }> {
  requirePermission(ctx, "students:update");
  const input = setPrimaryGuardianSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const target = await tx.guardian.findFirst({
      where: { id: input.guardianId, studentId: input.studentId },
      select: { id: true, isPrimary: true },
    });
    if (target === null) {
      throw notFoundError("STU_GUARDIAN_NOT_FOUND", "Guardian not found.");
    }
    if (target.isPrimary) return { guardianId: target.id };

    const current = await tx.guardian.findFirst({
      where: { studentId: input.studentId, isPrimary: true },
      select: { id: true },
    });
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      current === null ? 1 : 2,
    );
    let i = 0;
    if (current !== null) {
      await tx.guardian.update({
        where: { id: current.id },
        data: {
          isPrimary: false,
          ...syncUpdateStamp({
            rowVersion: rowVersions[i++] ?? 0n,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }
    await tx.guardian.update({
      where: { id: target.id },
      data: {
        isPrimary: true,
        ...syncUpdateStamp({
          rowVersion: rowVersions[i] ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "students.guardian.primary_changed",
      entityType: "guardian",
      entityId: target.id,
      before: current ?? undefined,
    });
    return { guardianId: target.id };
  });
}

export async function setPrimaryPhone(
  ctx: TenantContext,
  rawInput: SetPrimaryPhoneInput,
): Promise<{ phoneId: string }> {
  requirePermission(ctx, "students:update");
  const input = setPrimaryPhoneSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const target = await tx.studentPhone.findFirst({
      where: { id: input.phoneId, studentId: input.studentId },
      select: { id: true, isPrimary: true },
    });
    if (target === null) {
      throw notFoundError("STU_PHONE_NOT_FOUND", "Phone number not found.");
    }
    if (target.isPrimary) return { phoneId: target.id };

    const current = await tx.studentPhone.findFirst({
      where: { studentId: input.studentId, isPrimary: true },
      select: { id: true },
    });
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      current === null ? 1 : 2,
    );
    let i = 0;
    if (current !== null) {
      await tx.studentPhone.update({
        where: { id: current.id },
        data: {
          isPrimary: false,
          ...syncUpdateStamp({
            rowVersion: rowVersions[i++] ?? 0n,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }
    await tx.studentPhone.update({
      where: { id: target.id },
      data: {
        isPrimary: true,
        ...syncUpdateStamp({
          rowVersion: rowVersions[i] ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "students.phone.primary_changed",
      entityType: "student_phone",
      entityId: target.id,
      before: current ?? undefined,
    });
    return { phoneId: target.id };
  });
}
