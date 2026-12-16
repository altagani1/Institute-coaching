import type { Prisma } from "@prisma/client";

import {
  isEnrollmentActiveOn,
  MarkSheetArgsSchema,
  MARK_SHEET_OP_SCHEMA,
  MARK_SHEET_MUTATION_TYPE,
  planEntryMerge,
  validateMarkWindow,
  type IncomingEntry,
  type ExistingEntryState,
  type MarkSheetArgs,
  type AttendanceStatus,
} from "@/lib/attendance";
import { asCivilDate, type CivilDate } from "@/lib/dates";
import { AppError, forbiddenError } from "@/lib/errors";
import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import { hasPermission } from "@/lib/permissions";
import {
  toRowVersionString,
  type HlcString,
  type OutboxMutation,
  type PushConflict,
} from "@/lib/sync-protocol";
import { loadTeacherScope, teacherOwns } from "@/server/dal/teacher-scope";
import type { TenantTransaction } from "@/server/db/rls";
import { writeAudit } from "@/server/services/audit/write-audit";
import { parseMutationArgs } from "@/server/services/sync/handlers/master-shared";
import { civilToDbDate } from "@/server/services/sync/handlers/master-tables/registry";
import {
  registerRebaseHandler,
  type RebaseHandler,
  type SyncApplyContext,
} from "@/server/services/sync/handlers/registry";
import { allocateRowVersion, syncUpdateStamp } from "@/server/services/sync/stamp";

/**
 * `attendance.markSheet` rebase handler — the S-category singleton merge
 * (sync-decision §6, 05 §4.4, 07 §5):
 *
 * 1. Re-verify authz against CURRENT permissions (+ teacher group scope /
 *    the teacher-self-leave carve-out).
 * 2. Backdate window against the mutation's HLC CAPTURE time (07 §5.7).
 * 3. UPSERT the sheet on its natural key — two offline markers converge to
 *    ONE sheet; `effects.sheetId` returns the canonical id. `roster_count`
 *    snapshots at first marking, server-derived from enrollments.
 * 4. Merge entries: UNION of exception sets; per-subject HLC LWW on overlap
 *    (explicit `present` overrides beat stale absents); every losing value
 *    archived to `sync_conflicts` and echoed in `conflicts` (observability,
 *    not control flow).
 * 5. Marks-vs-roster drift: an entry for a student with no active enrollment
 *    on that date is APPLIED but flagged into `sync_conflicts`
 *    (`field: 'roster_drift'`) — attendance is testimony, not derived state.
 * 6. `allocateRowVersion` + stamp per touched row; audit `source: 'sync'`.
 *
 * NOT `serializable`: attendance is not a money path (sync-decision §5 —
 * "Money handlers run SERIALIZABLE; others READ COMMITTED"). The natural-key
 * race between two concurrent devices is backstopped by
 * `uq_attendance_sheets_*`: the second insert raises P2002, which the push
 * core classifies as transient — the client retries and takes the merge path.
 */

interface SheetScopeRefs {
  classId: string;
  sectionId: string;
  batchId: string;
}

function scopeInvalid(message: string): AppError {
  return new AppError("ATT_SHEET_SCOPE_INVALID", message, 400);
}

/** Resolve + validate the student-sheet triple against current structure. */
async function assertStudentSheetScope(
  tx: TenantTransaction,
  refs: SheetScopeRefs,
): Promise<{ sessionStart: CivilDate | undefined }> {
  const [cls, section, batch] = await Promise.all([
    tx.class.findFirst({ where: { id: refs.classId }, select: { id: true } }),
    tx.section.findFirst({
      where: { id: refs.sectionId },
      select: { id: true, classId: true },
    }),
    tx.batch.findFirst({
      where: { id: refs.batchId },
      select: { id: true, academicSession: { select: { startDate: true } } },
    }),
  ]);
  if (cls === null) throw scopeInvalid("The class does not exist.");
  if (section === null) throw scopeInvalid("The section does not exist.");
  if (section.classId !== refs.classId) {
    throw scopeInvalid("The section does not belong to the class.");
  }
  if (batch === null) throw scopeInvalid("The batch does not exist.");
  const startDate = batch.academicSession?.startDate;
  return {
    sessionStart:
      startDate === undefined
        ? undefined
        : asCivilDate(startDate.toISOString().slice(0, 10)),
  };
}

/** Server-side roster rule = the shared `isEnrollmentActiveOn` predicate. */
function enrollmentActiveFilter(dbDate: Date): Prisma.EnrollmentWhereInput {
  return {
    enrolledOn: { lte: dbDate },
    OR: [{ endedOn: null, status: "active" }, { endedOn: { gte: dbDate } }],
  };
}

/** Entries whose subject rows do not exist are deterministic rejects. */
async function assertSubjectsExist(
  tx: TenantTransaction,
  args: MarkSheetArgs,
): Promise<void> {
  if (args.sheetType === "student") {
    const ids = args.entries.flatMap((entry) =>
      entry.studentId === undefined ? [] : [entry.studentId],
    );
    if (ids.length === 0) return;
    // `deletedAt: {}` keeps tombstoned students addressable — attendance is
    // testimony; a withdrawn student's mark still lands (and flags drift).
    const found = await tx.student.findMany({
      where: { id: { in: ids }, deletedAt: {} },
      select: { id: true },
    });
    if (found.length !== new Set(ids).size) {
      throw new AppError(
        "ATT_ENTRY_SUBJECT_UNKNOWN",
        "An attendance entry references a student that does not exist.",
        404,
      );
    }
    return;
  }
  const ids = args.entries.flatMap((entry) =>
    entry.teacherId === undefined ? [] : [entry.teacherId],
  );
  if (ids.length === 0) return;
  const found = await tx.teacher.findMany({
    where: { id: { in: ids }, deletedAt: {} },
    select: { id: true },
  });
  if (found.length !== new Set(ids).size) {
    throw new AppError(
      "ATT_ENTRY_SUBJECT_UNKNOWN",
      "An attendance entry references a teacher that does not exist.",
      404,
    );
  }
}

/**
 * Role gate (ADR-5 row 6): admin — any sheet; receptionist — STUDENT sheets
 * only; teacher — own groups for student sheets, and on the teacher sheet
 * exactly one thing: their own `leave` request (`approval_status='pending'`,
 * 07 §5.2). Throws `ATT_NOT_ASSIGNED` / `PERM_FORBIDDEN` deterministically.
 */
async function assertMarkAuthorization(
  tx: TenantTransaction,
  ctx: SyncApplyContext,
  args: MarkSheetArgs,
): Promise<void> {
  const role = ctx.tenant.role;
  const needed = "attendance:create" as const;
  if (!hasPermission(role, needed) || !hasPermission(role, "attendance:update")) {
    throw forbiddenError();
  }
  if (role === "admin") return;

  if (args.sheetType === "teacher") {
    if (role !== "teacher") {
      // Receptionist: matrix row 6 — students only (07 §5.2 resolves this).
      throw forbiddenError("Only admins mark teacher attendance.");
    }
    const scope = await loadTeacherScope(tx, ctx.tenant.userId);
    const selfOnly =
      scope.teacherId !== null &&
      args.entries.length > 0 &&
      args.entries.every(
        (entry) =>
          entry.teacherId === scope.teacherId &&
          entry.status === "leave" &&
          entry.approvalStatus === "pending",
      );
    if (!selfOnly) {
      throw forbiddenError(
        "Teachers may only submit their own leave request on the staff sheet.",
      );
    }
    return;
  }

  if (role === "teacher") {
    const scope = await loadTeacherScope(tx, ctx.tenant.userId);
    const target = {
      classId: args.classId ?? "",
      sectionId: args.sectionId ?? "",
      batchId: args.batchId ?? "",
    };
    if (!teacherOwns(scope, target)) {
      throw new AppError(
        "ATT_NOT_ASSIGNED",
        "You are not assigned to this class/section/batch.",
        403,
      );
    }
  }
  // receptionist + student sheet: allowed (attendance:create/update above).
}

interface EntryRow {
  id: string;
  studentId: string | null;
  teacherId: string | null;
  status: string;
  remarks: string | null;
  approvalStatus: string | null;
  hlc: string;
}

function toIncoming(args: MarkSheetArgs): IncomingEntry[] {
  return args.entries.map((entry) => ({
    entryId: entry.entryId,
    subjectId: (entry.studentId ?? entry.teacherId) as string,
    status: entry.status,
    remarks: entry.remarks ?? null,
    approvalStatus: entry.approvalStatus ?? null,
  }));
}

function existingBySubject(rows: EntryRow[]): Map<string, ExistingEntryState> {
  const map = new Map<string, ExistingEntryState>();
  for (const row of rows) {
    const subject = row.studentId ?? row.teacherId;
    if (subject === null) continue;
    map.set(subject, {
      id: row.id,
      status: row.status as AttendanceStatus,
      remarks: row.remarks,
      approvalStatus: row.approvalStatus,
      hlc: row.hlc,
    });
  }
  return map;
}

async function archiveEntryConflict(
  tx: TenantTransaction,
  ctx: SyncApplyContext,
  mutation: OutboxMutation,
  input: {
    entryId: string;
    field: string;
    losingValue: Prisma.InputJsonValue;
    losingHlc: string;
    winningHlc: string;
  },
): Promise<PushConflict> {
  await tx.syncConflict.create({
    data: {
      id: newId(),
      instituteId: ctx.tenant.instituteId,
      tableName: "attendance_entries",
      entityId: input.entryId,
      field: input.field,
      losingValue: input.losingValue,
      losingHlc: input.losingHlc,
      winningHlc: input.winningHlc,
      losingMutationDeviceId: ctx.deviceId,
      losingMutationId: BigInt(mutation.mutationId),
    },
  });
  return {
    table: "attendance_entries",
    entityId: input.entryId,
    field: input.field,
    losingHlc: input.losingHlc as HlcString,
    winningHlc: input.winningHlc as HlcString,
  };
}

export const markSheetHandler: RebaseHandler = async (tx, ctx, mutation) => {
  const args = parseMutationArgs(MarkSheetArgsSchema, mutation.args);

  await assertMarkAuthorization(tx, ctx, args);
  await assertSubjectsExist(tx, args);

  const settings = await tx.instituteSettings.findFirst({
    select: { timezone: true, attendanceBackdateLimitDays: true },
  });
  const timeZone = settings?.timezone ?? "Asia/Karachi";
  const backdateLimitDays = settings?.attendanceBackdateLimitDays ?? 3;

  const date = asCivilDate(args.date);
  const dbDate = civilToDbDate(date);

  let sessionStart: CivilDate | undefined;
  if (args.sheetType === "student") {
    const scope = await assertStudentSheetScope(tx, {
      classId: args.classId as string,
      sectionId: args.sectionId as string,
      batchId: args.batchId as string,
    });
    sessionStart = scope.sessionStart;
  }

  // Window vs HLC CAPTURE time (clamped — future skew already capped).
  const window = validateMarkWindow({
    date,
    captureMs: ctx.clampedHlc.physical,
    timeZone,
    backdateLimitDays,
    isAdmin: ctx.tenant.role === "admin",
    sessionStart,
  });
  if (!window.ok) {
    throw new AppError(window.code, window.message, 422);
  }

  // ---- sheet upsert on the natural key (§6: ONE sheet per key) -------------
  const existingSheet =
    args.sheetType === "student"
      ? await tx.attendanceSheet.findFirst({
          where: {
            sheetType: "student",
            classId: args.classId as string,
            sectionId: args.sectionId as string,
            batchId: args.batchId as string,
            attendanceDate: dbDate,
          },
          select: { id: true },
        })
      : await tx.attendanceSheet.findFirst({
          where: { sheetType: "teacher", attendanceDate: dbDate },
          select: { id: true },
        });

  const rowVersions: bigint[] = [];
  let sheetId: string;

  if (existingSheet === null) {
    const rosterCount =
      args.sheetType === "student"
        ? await tx.enrollment.count({
            where: {
              classId: args.classId as string,
              sectionId: args.sectionId as string,
              batchId: args.batchId as string,
              ...enrollmentActiveFilter(dbDate),
            },
          })
        : null;
    const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
    rowVersions.push(rowVersion);
    // Inline `syncCreateStamp` fields: the helper returns a wide Record and
    // Prisma's `Exact` input check (rightly) rejects widened spreads.
    const sheetData: Prisma.AttendanceSheetUncheckedCreateInput = {
      id: args.sheetId,
      instituteId: ctx.tenant.instituteId,
      sheetType: args.sheetType,
      classId: args.classId ?? null,
      sectionId: args.sectionId ?? null,
      batchId: args.batchId ?? null,
      attendanceDate: dbDate,
      rosterCount,
      markedBy: ctx.tenant.userId,
      notes: args.notes ?? null,
      version: 1,
      rowVersion,
      hlc: encodeHlc(ctx.clampedHlc),
      createdBy: ctx.tenant.userId,
      updatedBy: ctx.tenant.userId,
    };
    await tx.attendanceSheet.create({ data: sheetData });
    sheetId = args.sheetId;
  } else {
    // Adopt the canonical sheet; the client re-keys on ack + pull (05 §4.4).
    sheetId = existingSheet.id;
  }

  // ---- entry merge: union + per-subject HLC LWW ----------------------------
  const existingRows = (await tx.attendanceEntry.findMany({
    where: { sheetId },
    select: {
      id: true,
      studentId: true,
      teacherId: true,
      status: true,
      remarks: true,
      approvalStatus: true,
      hlc: true,
    },
  })) as EntryRow[];

  const incoming = toIncoming(args);
  const incomingHlc = encodeHlc(ctx.clampedHlc);
  const decisions = planEntryMerge(existingBySubject(existingRows), incoming, incomingHlc);

  const conflicts: PushConflict[] = [];
  const entryIds: Record<string, string> = {};
  /** subject id → canonical entry id, for the entries this save applied. */
  const appliedBySubject = new Map<string, string>();

  for (const decision of decisions) {
    const entry = decision.entry;
    const isStudent = args.sheetType === "student";
    if (decision.kind === "insert") {
      const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
      rowVersions.push(rowVersion);
      const entryData: Prisma.AttendanceEntryUncheckedCreateInput = {
        id: entry.entryId,
        instituteId: ctx.tenant.instituteId,
        sheetId,
        studentId: isStudent ? entry.subjectId : null,
        teacherId: isStudent ? null : entry.subjectId,
        status: entry.status,
        remarks: entry.remarks,
        approvalStatus: entry.approvalStatus,
        version: 1,
        rowVersion,
        hlc: incomingHlc,
        createdBy: ctx.tenant.userId,
        updatedBy: ctx.tenant.userId,
      };
      await tx.attendanceEntry.create({ data: entryData });
      entryIds[entry.entryId] = entry.entryId;
      appliedBySubject.set(entry.subjectId, entry.entryId);
    } else if (decision.kind === "update") {
      const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
      rowVersions.push(rowVersion);
      await tx.attendanceEntry.updateMany({
        where: { id: decision.id },
        data: {
          status: entry.status,
          remarks: entry.remarks,
          approvalStatus: entry.approvalStatus,
          ...syncUpdateStamp({
            rowVersion,
            hlc: ctx.clampedHlc,
            actor: ctx.tenant.userId,
          }),
        },
      });
      entryIds[entry.entryId] = decision.id;
      appliedBySubject.set(entry.subjectId, decision.id);
      conflicts.push(
        await archiveEntryConflict(tx, ctx, mutation, {
          entryId: decision.id,
          field: "status",
          losingValue: {
            status: decision.losing.status,
            remarks: decision.losing.remarks,
            approval_status: decision.losing.approvalStatus,
          },
          losingHlc: decision.losing.hlc,
          winningHlc: incomingHlc,
        }),
      );
    } else if (decision.kind === "stale") {
      entryIds[entry.entryId] = decision.id;
      conflicts.push(
        await archiveEntryConflict(tx, ctx, mutation, {
          entryId: decision.id,
          field: "status",
          losingValue: {
            status: entry.status,
            remarks: entry.remarks,
            approval_status: entry.approvalStatus,
          },
          losingHlc: incomingHlc,
          winningHlc: decision.winningHlc,
        }),
      );
    } else {
      entryIds[entry.entryId] = decision.id;
    }
  }

  // ---- marks-vs-roster drift (05 §5.5): applied, but flagged ---------------
  if (args.sheetType === "student" && appliedBySubject.size > 0) {
    const enrollments = await tx.enrollment.findMany({
      where: {
        studentId: { in: [...appliedBySubject.keys()] },
        classId: args.classId as string,
        sectionId: args.sectionId as string,
        batchId: args.batchId as string,
      },
      select: { studentId: true, status: true, enrolledOn: true, endedOn: true },
    });
    const activeStudents = new Set(
      enrollments
        .filter((enrollment) =>
          isEnrollmentActiveOn(
            {
              status: enrollment.status,
              enrolled_on: enrollment.enrolledOn.toISOString().slice(0, 10),
              ended_on: enrollment.endedOn?.toISOString().slice(0, 10) ?? null,
            },
            date,
          ),
        )
        .map((enrollment) => enrollment.studentId),
    );
    for (const [subject, appliedEntryId] of appliedBySubject) {
      if (activeStudents.has(subject)) continue;
      await tx.syncConflict.create({
        data: {
          id: newId(),
          instituteId: ctx.tenant.instituteId,
          tableName: "attendance_entries",
          entityId: appliedEntryId,
          field: "roster_drift",
          losingValue: { student_id: subject, date },
          losingHlc: incomingHlc,
          winningHlc: incomingHlc,
          losingMutationDeviceId: ctx.deviceId,
          losingMutationId: BigInt(mutation.mutationId),
        },
      });
    }
  }

  await writeAudit(tx, ctx.tenant, {
    action: "attendance.sheet.marked",
    entityType: "attendance_sheet",
    entityId: sheetId,
    after: {
      sheet_type: args.sheetType,
      attendance_date: date,
      class_id: args.classId ?? null,
      section_id: args.sectionId ?? null,
      batch_id: args.batchId ?? null,
      entries: incoming.map((entry) => ({
        subject_id: entry.subjectId,
        status: entry.status,
      })),
      applied: appliedBySubject.size,
      conflicts: conflicts.length,
    },
    source: "sync",
  });

  return {
    mutationId: mutation.mutationId,
    status: "applied",
    effects: {
      sheetId,
      entryIds,
      rowVersions: rowVersions.map(toRowVersionString),
    },
    ...(conflicts.length > 0 ? { conflicts } : {}),
  };
};

registerRebaseHandler(MARK_SHEET_MUTATION_TYPE, {
  handler: markSheetHandler,
  opSchemas: [MARK_SHEET_OP_SCHEMA],
  // READ COMMITTED per sync-decision §5 (not a money path) — see header note.
});
