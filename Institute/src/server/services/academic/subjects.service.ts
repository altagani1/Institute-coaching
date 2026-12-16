import type { Prisma } from "@prisma/client";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { serverHlc } from "@/server/services/academic/hlc";
import {
  allocateRowVersion,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";
import { bumpUserScopeVersion } from "@/server/services/sync/scope-version";
import {
  assignTeacherSchema,
  deleteSubjectSchema,
  endAssignmentSchema,
  type AssignTeacherInput,
  type DeleteSubjectInput,
  type EndAssignmentInput,
} from "@/features/subjects/schemas";

/**
 * Subjects-module domain service (07 §2). `teacher_assignments` is the RBAC
 * ownership-scope source (ADR-5) and the teacher pull-bucket predicate
 * (sync §5) — **every assignment write bumps `sync_scope_versions` for the
 * affected teacher's user in the same transaction** (07 §2.3), which makes
 * the teacher's next pull return `resetBuckets`. Write path per 03 §10.2:
 * assignment writes are Server Actions (`assignTeacher`), not outbox
 * mutations.
 */

function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

export async function assignTeacher(
  ctx: TenantContext,
  rawInput: AssignTeacherInput,
): Promise<{ assignmentId: string; alreadyExisted: boolean }> {
  requirePermission(ctx, "subjects:update");
  const input = assignTeacherSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    // Idempotent replay on the client-minted UUID (03 §7.2 regime 2).
    const replay = await tx.teacherAssignment.findFirst({
      where: { id: input.assignmentId, deletedAt: {} },
      select: { id: true },
    });
    if (replay !== null) {
      return { assignmentId: input.assignmentId, alreadyExisted: true };
    }

    const teacher = await tx.teacher.findFirst({
      where: { id: input.teacherId },
      select: { id: true, fullName: true, userId: true, employmentStatus: true },
    });
    if (teacher === null) {
      throw notFoundError("SUB_TEACHER_NOT_FOUND", "This teacher does not exist.");
    }
    if (teacher.employmentStatus !== "active") {
      throw new AppError(
        "SUB_TEACHER_INACTIVE",
        `${teacher.fullName} is not an active teacher.`,
        409,
      );
    }
    const subject = await tx.subject.findFirst({
      where: { id: input.subjectId },
      select: { id: true, name: true },
    });
    if (subject === null) {
      throw notFoundError("SUB_NOT_FOUND", "This subject does not exist.");
    }
    const section = await tx.section.findFirst({
      where: { id: input.sectionId, classId: input.classId },
      select: { id: true },
    });
    if (section === null) {
      throw notFoundError(
        "SUB_SECTION_NOT_FOUND",
        "This section does not exist in the selected class.",
      );
    }
    const batch = await tx.batch.findFirst({
      where: { id: input.batchId },
      select: { id: true, status: true },
    });
    if (batch === null) {
      throw notFoundError("SUB_BATCH_NOT_FOUND", "This batch does not exist.");
    }
    if (batch.status !== "active") {
      throw new AppError(
        "SUB_BATCH_CLOSED",
        "This batch is closed — assignments are frozen.",
        409,
      );
    }

    // Live duplicate guard mirroring uq_teacher_assignments_scope.
    const duplicate = await tx.teacherAssignment.findFirst({
      where: {
        teacherId: input.teacherId,
        subjectId: input.subjectId,
        classId: input.classId,
        sectionId: input.sectionId,
        batchId: input.batchId,
      },
      select: { id: true },
    });
    if (duplicate !== null) {
      throw new AppError(
        "SUB_ASSIGNMENT_EXISTS",
        "This teacher already has this exact assignment.",
        409,
        { details: { assignmentId: duplicate.id } },
      );
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    // The stamp spread is Record<string, unknown>; assert the checked shape.
    const data = {
      id: input.assignmentId,
      instituteId: ctx.instituteId,
      teacherId: input.teacherId,
      subjectId: input.subjectId,
      classId: input.classId,
      sectionId: input.sectionId,
      batchId: input.batchId,
      ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
    } as Prisma.TeacherAssignmentUncheckedCreateInput;
    await tx.teacherAssignment.create({ data });

    // Pull-scope change → scopeVersion bump in the SAME tx (sync §5).
    if (teacher.userId !== null) {
      await bumpUserScopeVersion(tx, teacher.userId);
    }

    await writeAudit(tx, ctx, {
      action: "subjects.assignment.created",
      entityType: "teacher_assignment",
      entityId: input.assignmentId,
      after: {
        teacher_id: input.teacherId,
        subject_id: input.subjectId,
        class_id: input.classId,
        section_id: input.sectionId,
        batch_id: input.batchId,
      },
      source: "online",
    });

    return { assignmentId: input.assignmentId, alreadyExisted: false };
  });
}

/**
 * Ending an assignment soft-deletes the row (07 §2.7): historical attendance
 * and marks keep meaning, and the partial unique index frees the slot for a
 * replacement.
 */
export async function endAssignment(
  ctx: TenantContext,
  rawInput: EndAssignmentInput,
): Promise<{ assignmentId: string }> {
  requirePermission(ctx, "subjects:update");
  const input = endAssignmentSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const assignment = await tx.teacherAssignment.findFirst({
      where: { id: input.assignmentId, deletedAt: {} },
      select: {
        id: true,
        deletedAt: true,
        teacher: { select: { userId: true } },
      },
    });
    if (assignment === null) {
      throw notFoundError(
        "SUB_ASSIGNMENT_NOT_FOUND",
        "This assignment does not exist.",
      );
    }
    if (assignment.deletedAt !== null) {
      return { assignmentId: input.assignmentId }; // idempotent replay
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.teacherAssignment.update({
      where: { id: input.assignmentId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    if (assignment.teacher.userId !== null) {
      await bumpUserScopeVersion(tx, assignment.teacher.userId);
    }
    await writeAudit(tx, ctx, {
      action: "subjects.assignment.ended",
      entityType: "teacher_assignment",
      entityId: input.assignmentId,
      source: "online",
    });
    return { assignmentId: input.assignmentId };
  });
}

/**
 * Online-only soft delete (07 §2.4). A subject with live `student_subjects`,
 * question-bank rows, timetable slots or assignments cannot be deleted —
 * `SUB_IN_USE` (07 §2.7); it can always be renamed instead.
 */
export async function deleteSubject(
  ctx: TenantContext,
  rawInput: DeleteSubjectInput,
): Promise<{ subjectId: string }> {
  requirePermission(ctx, "subjects:delete");
  const input = deleteSubjectSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const subject = await tx.subject.findFirst({
      where: { id: input.subjectId },
      select: { id: true, name: true, code: true },
    });
    if (subject === null) {
      throw notFoundError("SUB_NOT_FOUND", "This subject does not exist.");
    }

    const [studentSubjects, assignments, slots, questions] = await Promise.all([
      tx.studentSubject.count({ where: { subjectId: input.subjectId } }),
      tx.teacherAssignment.count({ where: { subjectId: input.subjectId } }),
      tx.classSchedule.count({ where: { subjectId: input.subjectId } }),
      tx.question.count({ where: { subjectId: input.subjectId } }),
    ]);
    if (studentSubjects + assignments + slots + questions > 0) {
      throw new AppError(
        "SUB_IN_USE",
        `"${subject.name}" is still referenced by student subject choices, ` +
          "teacher assignments, timetable slots or question-bank content.",
        409,
        { details: { studentSubjects, assignments, slots, questions } },
      );
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.subject.update({
      where: { id: input.subjectId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "subjects.subject.deleted",
      entityType: "subject",
      entityId: input.subjectId,
      before: { name: subject.name, code: subject.code },
      after: { deleted: true },
      source: "online",
    });
    return { subjectId: input.subjectId };
  });
}
