import type { Prisma } from "@prisma/client";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { serverHlc } from "@/server/services/academic/hlc";
import {
  allocateRowVersion,
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";
import { bumpUserScopeVersion } from "@/server/services/sync/scope-version";
import {
  closeBatchSchema,
  deleteClassSchema,
  deleteSectionSchema,
  placeSlotSchema,
  removeSlotSchema,
  setCurrentSessionSchema,
  type CloseBatchInput,
  type DeleteClassInput,
  type DeleteSectionInput,
  type PlaceSlotInput,
  type RemoveSlotInput,
  type SetCurrentSessionInput,
} from "@/features/classes/schemas";

/**
 * Classes-module domain service (03 §1.2 — services own invariants and
 * transactions; the Server Actions in `features/classes/actions.ts` are thin
 * adapters). Everything here is ONLINE-ONLY by module decision (07 §1.5):
 * structure deletes, batch close, the single-current session flip, and
 * timetable slot placement/removal. Offline-capable structure edits travel
 * as `master.create`/`master.update` through the sync rebase handlers and
 * never reach this file.
 *
 * Every write to a synced table allocates `row_version`s and stamps sync
 * columns INSIDE the transaction (stamp.ts contract) and writes its ADR-6
 * audit row in the same transaction.
 */

function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

/** Naive clock `HH:MM` → the wire value of a Postgres `time` column. */
function clockToDbTime(value: string): Date {
  return new Date(`1970-01-01T${value}:00.000Z`);
}

function dbTimeToClock(value: Date): string {
  return value.toISOString().slice(11, 16);
}

const DAY_NAMES = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

function dayName(dayOfWeek: number): string {
  return DAY_NAMES[dayOfWeek - 1] ?? `day ${dayOfWeek}`;
}

async function requireActiveBatch(
  tx: TenantTransaction,
  batchId: string,
): Promise<{ id: string; status: string }> {
  const batch = await tx.batch.findFirst({
    where: { id: batchId },
    select: { id: true, status: true },
  });
  if (batch === null) {
    throw notFoundError("CLS_NOT_FOUND", "This batch does not exist.");
  }
  if (batch.status !== "active") {
    throw new AppError(
      "CLS_BATCH_CLOSED",
      "This batch is closed — its timetable and structure are frozen.",
      409,
    );
  }
  return batch;
}

/* -------------------------------------------------------------------------- *
 * Timetable (07 §1.2 builder flow; hard backstop = 02 §3.7 EXCLUDE gist)
 * -------------------------------------------------------------------------- */

export interface PlacedSlot {
  slotId: string;
  alreadyExisted: boolean;
}

export async function placeScheduleSlot(
  ctx: TenantContext,
  rawInput: PlaceSlotInput,
): Promise<PlacedSlot> {
  requirePermission(ctx, "classes:update");
  const input = placeSlotSchema.parse(rawInput);
  const startTime = clockToDbTime(input.startTime);
  const endTime = clockToDbTime(input.endTime);

  return withTenantTransaction(ctx, async (tx) => {
    // Idempotent replay on the client-minted UUID (03 §7.2 regime 2).
    const existing = await tx.classSchedule.findFirst({
      where: { id: input.slotId, deletedAt: {} },
      select: { id: true },
    });
    if (existing !== null) {
      return { slotId: input.slotId, alreadyExisted: true };
    }

    await requireActiveBatch(tx, input.batchId);
    // Composite existence: the section must belong to the class (02 §13).
    const section = await tx.section.findFirst({
      where: { id: input.sectionId, classId: input.classId },
      select: { id: true, name: true, class: { select: { name: true } } },
    });
    if (section === null) {
      throw notFoundError(
        "CLS_NOT_FOUND",
        "This section does not exist in the selected class.",
      );
    }
    const subject = await tx.subject.findFirst({
      where: { id: input.subjectId },
      select: { id: true, name: true },
    });
    if (subject === null) {
      throw notFoundError("CLS_NOT_FOUND", "This subject does not exist.");
    }

    // (a) Section not double-booked (07 §1.2a).
    const sectionClash = await tx.classSchedule.findFirst({
      where: {
        classId: input.classId,
        sectionId: input.sectionId,
        batchId: input.batchId,
        dayOfWeek: input.dayOfWeek,
        startTime: { lt: endTime },
        endTime: { gt: startTime },
      },
      select: {
        id: true,
        startTime: true,
        endTime: true,
        subject: { select: { name: true } },
      },
    });
    if (sectionClash !== null) {
      throw new AppError(
        "CLS_SECTION_SLOT_CLASH",
        `${section.class.name} ${section.name} already has ` +
          `${sectionClash.subject.name} on ${dayName(input.dayOfWeek)} ` +
          `${dbTimeToClock(sectionClash.startTime)}–${dbTimeToClock(sectionClash.endTime)}.`,
        409,
        { details: { conflictingSlotId: sectionClash.id } },
      );
    }

    if (input.teacherId !== undefined) {
      const teacher = await tx.teacher.findFirst({
        where: { id: input.teacherId },
        select: { id: true, fullName: true },
      });
      if (teacher === null) {
        throw notFoundError("CLS_NOT_FOUND", "This teacher does not exist.");
      }

      // (b) Teacher not booked anywhere else at an overlapping time (07 §1.2b)
      //     — friendly error says WHO is busy and WHERE.
      const teacherClash = await tx.classSchedule.findFirst({
        where: {
          teacherId: input.teacherId,
          dayOfWeek: input.dayOfWeek,
          startTime: { lt: endTime },
          endTime: { gt: startTime },
        },
        select: {
          id: true,
          startTime: true,
          endTime: true,
          subject: { select: { name: true } },
          section: { select: { name: true } },
          class: { select: { name: true } },
        },
      });
      if (teacherClash !== null) {
        throw new AppError(
          "CLS_TEACHER_SLOT_CLASH",
          `${teacher.fullName} is already teaching ${teacherClash.class.name} ` +
            `${teacherClash.section.name} (${teacherClash.subject.name}) on ` +
            `${dayName(input.dayOfWeek)} ${dbTimeToClock(teacherClash.startTime)}–` +
            `${dbTimeToClock(teacherClash.endTime)}.`,
          409,
          { details: { conflictingSlotId: teacherClash.id } },
        );
      }

      // (c) Teacher actually assigned this subject+group — overridable
      //     warning, substitute periods are real (07 §1.2c).
      if (input.allowUnassignedTeacher !== true) {
        const assignment = await tx.teacherAssignment.findFirst({
          where: {
            teacherId: input.teacherId,
            subjectId: input.subjectId,
            classId: input.classId,
            sectionId: input.sectionId,
            batchId: input.batchId,
          },
          select: { id: true },
        });
        if (assignment === null) {
          throw new AppError(
            "CLS_TEACHER_NOT_ASSIGNED",
            `${teacher.fullName} is not assigned ${subject.name} for ` +
              `${section.class.name} ${section.name} in this batch. ` +
              "Place as a substitute period to continue.",
            409,
            { details: { canOverride: true } },
          );
        }
      }
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    // The stamp spread is Record<string, unknown>; assert the checked shape.
    const data = {
      id: input.slotId,
      instituteId: ctx.instituteId,
      classId: input.classId,
      sectionId: input.sectionId,
      batchId: input.batchId,
      subjectId: input.subjectId,
      teacherId: input.teacherId ?? null,
      dayOfWeek: input.dayOfWeek,
      startTime,
      endTime,
      room: input.room ?? null,
      ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
    } as Prisma.ClassScheduleUncheckedCreateInput;
    await tx.classSchedule.create({ data });

    await writeAudit(tx, ctx, {
      action: "classes.schedule.placed",
      entityType: "class_schedule",
      entityId: input.slotId,
      after: {
        class_id: input.classId,
        section_id: input.sectionId,
        batch_id: input.batchId,
        subject_id: input.subjectId,
        teacher_id: input.teacherId ?? null,
        day_of_week: input.dayOfWeek,
        start_time: input.startTime,
        end_time: input.endTime,
        room: input.room ?? null,
      },
      source: "online",
    });

    return { slotId: input.slotId, alreadyExisted: false };
  });
}

export async function removeScheduleSlot(
  ctx: TenantContext,
  rawInput: RemoveSlotInput,
): Promise<{ slotId: string }> {
  requirePermission(ctx, "classes:delete");
  const input = removeSlotSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const slot = await tx.classSchedule.findFirst({
      where: { id: input.slotId, deletedAt: {} },
      select: { id: true, deletedAt: true, batchId: true },
    });
    if (slot === null) {
      throw notFoundError("CLS_NOT_FOUND", "This timetable slot does not exist.");
    }
    if (slot.deletedAt !== null) {
      return { slotId: input.slotId }; // idempotent replay
    }
    await requireActiveBatch(tx, slot.batchId);

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.classSchedule.update({
      where: { id: input.slotId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "classes.schedule.removed",
      entityType: "class_schedule",
      entityId: input.slotId,
      source: "online",
    });
    return { slotId: input.slotId };
  });
}

/* -------------------------------------------------------------------------- *
 * Session / batch lifecycle (07 §1.2)
 * -------------------------------------------------------------------------- */

export async function setCurrentSession(
  ctx: TenantContext,
  rawInput: SetCurrentSessionInput,
): Promise<{ sessionId: string }> {
  requirePermission(ctx, "classes:update");
  const input = setCurrentSessionSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const session = await tx.academicSession.findFirst({
      where: { id: input.sessionId },
      select: { id: true, isCurrent: true, name: true },
    });
    if (session === null) {
      throw notFoundError("CLS_NOT_FOUND", "This academic session does not exist.");
    }
    if (session.isCurrent) return { sessionId: input.sessionId }; // idempotent

    const current = await tx.academicSession.findMany({
      where: { isCurrent: true },
      select: { id: true },
    });
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      current.length + 1,
    );
    // Unset first — uq_academic_sessions_current is immediate.
    for (const [index, row] of current.entries()) {
      await tx.academicSession.update({
        where: { id: row.id },
        data: {
          isCurrent: false,
          ...syncUpdateStamp({
            rowVersion: rowVersions[index] ?? rowVersions[0]!,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }
    await tx.academicSession.update({
      where: { id: input.sessionId },
      data: {
        isCurrent: true,
        ...syncUpdateStamp({
          rowVersion: rowVersions[current.length]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "classes.session.made_current",
      entityType: "academic_session",
      entityId: input.sessionId,
      after: { name: session.name, is_current: true },
      source: "online",
    });
    return { sessionId: input.sessionId };
  });
}

export async function closeBatch(
  ctx: TenantContext,
  rawInput: CloseBatchInput,
): Promise<{ batchId: string }> {
  requirePermission(ctx, "classes:update");
  const input = closeBatchSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const batch = await tx.batch.findFirst({
      where: { id: input.batchId },
      select: { id: true, status: true, name: true },
    });
    if (batch === null) {
      throw notFoundError("CLS_NOT_FOUND", "This batch does not exist.");
    }
    if (batch.status === "closed") return { batchId: input.batchId }; // idempotent

    const activeEnrollments = await tx.enrollment.count({
      where: { batchId: input.batchId, status: "active" },
    });
    if (activeEnrollments > 0) {
      throw new AppError(
        "CLS_BATCH_HAS_ACTIVE_ENROLLMENTS",
        `${activeEnrollments} student(s) are still actively enrolled in ` +
          `"${batch.name}". Promote, transfer or withdraw them first.`,
        409,
        { details: { activeEnrollments } },
      );
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.batch.update({
      where: { id: input.batchId },
      data: {
        status: "closed",
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "classes.batch.closed",
      entityType: "batch",
      entityId: input.batchId,
      before: { status: "active" },
      after: { status: "closed" },
      source: "online",
    });
    return { batchId: input.batchId };
  });
}

/* -------------------------------------------------------------------------- *
 * Structure deletes (online-only, 07 §1.5; catalog errors 03 §10.2)
 * -------------------------------------------------------------------------- */

interface CascadeCounts {
  sections: number;
  slots: number;
  assignments: number;
}

/**
 * Soft-delete every live dependent of a class/section: sections (class
 * scope), timetable slots and teacher assignments. Assignments feed
 * `resolveTeacherScope` and the teacher pull buckets, so each affected
 * teacher's user gets a `sync_scope_versions` bump in the SAME transaction.
 */
async function cascadeStructureDelete(
  tx: TenantTransaction,
  ctx: TenantContext,
  scope: { classId: string } | { sectionId: string },
): Promise<CascadeCounts> {
  const where =
    "classId" in scope
      ? { classId: scope.classId }
      : { sectionId: scope.sectionId };
  const now = new Date();

  const sections =
    "classId" in scope
      ? await tx.section.findMany({
          where: { classId: scope.classId },
          select: { id: true },
        })
      : [];
  const slots = await tx.classSchedule.findMany({ where, select: { id: true } });
  const assignments = await tx.teacherAssignment.findMany({
    where,
    select: { id: true, teacher: { select: { userId: true } } },
  });

  const total = sections.length + slots.length + assignments.length;
  if (total > 0) {
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, total);
    let cursor = 0;
    const stamp = () => ({
      deletedAt: now,
      ...syncUpdateStamp({
        rowVersion: rowVersions[cursor++]!,
        hlc: serverHlc(now),
        actor: ctx.userId,
      }),
    });
    for (const row of sections) {
      await tx.section.update({ where: { id: row.id }, data: stamp() });
    }
    for (const row of slots) {
      await tx.classSchedule.update({ where: { id: row.id }, data: stamp() });
    }
    for (const row of assignments) {
      await tx.teacherAssignment.update({ where: { id: row.id }, data: stamp() });
    }
    const affectedUsers = new Set(
      assignments
        .map((row) => row.teacher.userId)
        .filter((userId): userId is string => userId !== null),
    );
    for (const userId of affectedUsers) {
      await bumpUserScopeVersion(tx, userId);
    }
  }

  return {
    sections: sections.length,
    slots: slots.length,
    assignments: assignments.length,
  };
}

export async function deleteClass(
  ctx: TenantContext,
  rawInput: DeleteClassInput,
): Promise<{ classId: string }> {
  requirePermission(ctx, "classes:delete");
  const input = deleteClassSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const klass = await tx.class.findFirst({
      where: { id: input.classId },
      select: { id: true, name: true },
    });
    if (klass === null) {
      throw notFoundError("CLS_NOT_FOUND", "This class does not exist.");
    }
    const enrollments = await tx.enrollment.count({
      where: { classId: input.classId, status: "active" },
    });
    if (enrollments > 0) {
      throw new AppError(
        "CLS_HAS_ENROLLMENTS",
        `"${klass.name}" still has ${enrollments} actively enrolled student(s).`,
        409,
        { details: { activeEnrollments: enrollments } },
      );
    }

    const cascade = await cascadeStructureDelete(tx, ctx, {
      classId: input.classId,
    });
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.class.update({
      where: { id: input.classId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "classes.class.deleted",
      entityType: "class",
      entityId: input.classId,
      before: { name: klass.name },
      after: { deleted: true, cascade: { ...cascade } },
      source: "online",
    });
    return { classId: input.classId };
  });
}

export async function deleteSection(
  ctx: TenantContext,
  rawInput: DeleteSectionInput,
): Promise<{ sectionId: string }> {
  requirePermission(ctx, "classes:delete");
  const input = deleteSectionSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const section = await tx.section.findFirst({
      where: { id: input.sectionId },
      select: { id: true, name: true, class: { select: { name: true } } },
    });
    if (section === null) {
      throw notFoundError("CLS_NOT_FOUND", "This section does not exist.");
    }
    const enrollments = await tx.enrollment.count({
      where: { sectionId: input.sectionId, status: "active" },
    });
    if (enrollments > 0) {
      throw new AppError(
        "CLS_HAS_ENROLLMENTS",
        `${section.class.name} ${section.name} still has ${enrollments} ` +
          "actively enrolled student(s).",
        409,
        { details: { activeEnrollments: enrollments } },
      );
    }

    const cascade = await cascadeStructureDelete(tx, ctx, {
      sectionId: input.sectionId,
    });
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.section.update({
      where: { id: input.sectionId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "classes.section.deleted",
      entityType: "section",
      entityId: input.sectionId,
      before: { name: section.name },
      after: { deleted: true, cascade: { ...cascade } },
      source: "online",
    });
    return { sectionId: input.sectionId };
  });
}
