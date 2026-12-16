import type { Prisma } from "@prisma/client";

import { asCivilDate, compareCivil, toCivilDate } from "@/lib/dates";
import { AppError, forbiddenError } from "@/lib/errors";
import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  ENTER_MARKS_MUTATION_TYPE,
  ENTER_MARKS_OP_SCHEMA,
  EnterMarksArgsSchema,
  isStudentEnrolledInSubject,
  planCellMerge,
  validateCellBounds,
  type EnterMarksArgs,
  type ExistingCellState,
  type IncomingCell,
} from "@/lib/marks";
import { hasPermission } from "@/lib/permissions";
import {
  toRowVersionString,
  type HlcString,
  type OutboxMutation,
  type PushConflict,
} from "@/lib/sync-protocol";
import { loadTeacherScope } from "@/server/dal/teacher-scope";
import type { TenantTransaction } from "@/server/db/rls";
import { writeAudit } from "@/server/services/audit/write-audit";
import { parseMutationArgs } from "@/server/services/sync/handlers/master-shared";
import {
  registerRebaseHandler,
  type RebaseHandler,
  type SyncApplyContext,
} from "@/server/services/sync/handlers/registry";
import { allocateRowVersion, syncUpdateStamp } from "@/server/services/sync/stamp";

/**
 * `marks.enterMarks` rebase handler — the S-category PER-CELL merge
 * (sync-decision §6: "Marks: identical per-cell merge keyed
 * `(test_session_id, student_id, subject_id)`"; 08 §6.3; 03 §10.2):
 *
 * 1. Re-verify authz against CURRENT permissions: teacher needs
 *    `marks:create`+`marks:update` AND assignment scope over the test's
 *    (class, section, batch, subject); admin corrects anywhere with
 *    `marks:update` (ADR-5 row 12 — admin has no `marks:create`, so an
 *    admin save may only touch EXISTING cells).
 * 2. Resolve the test; the args' denormalized scope quadruple must match it
 *    (`MRK_SCOPE_MISMATCH` — the natural key is never trusted blind).
 * 3. `0 ≤ obtained ≤ total_marks` (`MRK_MARKS_EXCEED_MAX`, cross-table so
 *    service-validated); entry before `test_date` vs the mutation's HLC
 *    CAPTURE time is `MRK_TEST_NOT_CONDUCTED`.
 * 4. Merge cells on the `(test_session_id, student_id, subject_id)` natural
 *    key: UNION per student, per-cell HLC LWW on overlap — two teachers (or
 *    teacher + admin) editing offline converge per student, never per sheet;
 *    every losing value archived to `sync_conflicts`.
 * 5. Cells for students without a live subject enrollment are APPLIED but
 *    flagged (`roster_drift`) — marks are testimony, exactly like attendance.
 * 6. `allocateRowVersion` + stamp per touched row; audit `source: 'sync'`.
 *    Post-publish saves apply normally — the session then shows the DERIVED
 *    "under correction" flag (entry HLC newer than `published_at`, 08 §6.6);
 *    nothing here rejects on a published session.
 *
 * NOT `serializable` (not a money path). The insert race between two
 * concurrent devices is backstopped by `uq_mark_entries_*`: the second
 * insert raises P2002, which the push core classifies as transient — the
 * client retries and takes the merge path.
 */

interface TestRow {
  id: string;
  testSessionId: string;
  subjectId: string;
  classId: string;
  sectionId: string | null;
  batchId: string;
  testDate: Date;
  totalMarks: number;
}

async function resolveTest(
  tx: TenantTransaction,
  args: EnterMarksArgs,
): Promise<TestRow> {
  const test = await tx.test.findFirst({
    where: { id: args.testId },
    select: {
      id: true,
      testSessionId: true,
      subjectId: true,
      classId: true,
      sectionId: true,
      batchId: true,
      testDate: true,
      totalMarks: true,
    },
  });
  if (test === null) {
    throw new AppError("MRK_TEST_NOT_FOUND", "This test does not exist.", 404);
  }
  const matches =
    test.testSessionId === args.testSessionId &&
    test.subjectId === args.subjectId &&
    test.classId === args.classId &&
    test.sectionId === (args.sectionId ?? null) &&
    test.batchId === args.batchId;
  if (!matches) {
    throw new AppError(
      "MRK_SCOPE_MISMATCH",
      "The save's session/subject/group does not match the test row.",
      422,
    );
  }
  return test;
}

/**
 * Role gate (ADR-5 row 12): teacher C R U own (assignment scope, subject
 * included); admin R U A — updates anywhere, but NO create (entries originate
 * from teachers; enforced per decision below); receptionist R only.
 */
async function assertMarksAuthorization(
  tx: TenantTransaction,
  ctx: SyncApplyContext,
  test: TestRow,
): Promise<void> {
  const role = ctx.tenant.role;
  if (!hasPermission(role, "marks:update")) {
    throw forbiddenError();
  }
  if (role === "admin") return;
  if (!hasPermission(role, "marks:create")) {
    throw forbiddenError();
  }
  const scope = await loadTeacherScope(tx, ctx.tenant.userId);
  const owns = scope.groups.some(
    (group) =>
      group.classId === test.classId &&
      group.batchId === test.batchId &&
      group.subjectId === test.subjectId &&
      (test.sectionId === null || group.sectionId === test.sectionId),
  );
  if (!owns) {
    throw new AppError(
      "MRK_NOT_ASSIGNED",
      "You are not assigned to this class/section/batch/subject.",
      403,
    );
  }
}

interface CellRow {
  id: string;
  studentId: string;
  obtainedMarks: number | null;
  isAbsent: boolean;
  remarks: string | null;
  hlc: string;
}

function existingByStudent(rows: CellRow[]): Map<string, ExistingCellState> {
  const map = new Map<string, ExistingCellState>();
  for (const row of rows) {
    map.set(row.studentId, {
      id: row.id,
      obtainedMarks: row.obtainedMarks,
      isAbsent: row.isAbsent,
      remarks: row.remarks,
      hlc: row.hlc,
    });
  }
  return map;
}

function toIncoming(args: EnterMarksArgs): IncomingCell[] {
  return args.entries.map((cell) => ({
    entryId: cell.entryId,
    studentId: cell.studentId,
    obtainedMarks: cell.obtainedMarks,
    isAbsent: cell.isAbsent,
    remarks: cell.remarks ?? null,
  }));
}

async function archiveCellConflict(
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
      tableName: "mark_entries",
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
    table: "mark_entries",
    entityId: input.entryId,
    field: input.field,
    losingHlc: input.losingHlc as HlcString,
    winningHlc: input.winningHlc as HlcString,
  };
}

export const enterMarksHandler: RebaseHandler = async (tx, ctx, mutation) => {
  const args = parseMutationArgs(EnterMarksArgsSchema, mutation.args);

  const test = await resolveTest(tx, args);
  await assertMarksAuthorization(tx, ctx, test);

  // ---- bounds vs the test's total (MRK_MARKS_EXCEED_MAX) -------------------
  for (const cell of args.entries) {
    const bounds = validateCellBounds(cell.obtainedMarks, test.totalMarks);
    if (!bounds.ok) {
      throw new AppError(bounds.code, bounds.message, 422, {
        details: { studentId: cell.studentId, obtainedMarks: cell.obtainedMarks },
      });
    }
  }

  // ---- no entry before the test is conducted (08 §6.3) ---------------------
  // Capture time = the mutation's clamped HLC physical (07 §5.7 precedent):
  // marks captured on test day and synced later are legitimate; marks
  // captured BEFORE the test date are not.
  const settings = await tx.instituteSettings.findFirst({
    select: { timezone: true },
  });
  const timeZone = settings?.timezone ?? "Asia/Karachi";
  const captureDay = toCivilDate(new Date(ctx.clampedHlc.physical), timeZone);
  const testDay = asCivilDate(test.testDate.toISOString().slice(0, 10));
  if (compareCivil(captureDay, testDay) < 0) {
    throw new AppError(
      "MRK_TEST_NOT_CONDUCTED",
      "Marks cannot be entered before the test date.",
      422,
    );
  }

  // ---- students must exist (tombstoned students stay addressable) ----------
  const studentIds = args.entries.map((cell) => cell.studentId);
  const students = await tx.student.findMany({
    where: { id: { in: studentIds }, deletedAt: {} },
    select: { id: true },
  });
  if (students.length !== new Set(studentIds).size) {
    throw new AppError(
      "MRK_STUDENT_UNKNOWN",
      "A marks cell references a student that does not exist.",
      404,
    );
  }

  // ---- per-cell merge on the natural key (sync §6) --------------------------
  const existingRows = (await tx.markEntry.findMany({
    where: {
      testSessionId: test.testSessionId,
      subjectId: test.subjectId,
      studentId: { in: studentIds },
    },
    select: {
      id: true,
      studentId: true,
      obtainedMarks: true,
      isAbsent: true,
      remarks: true,
      hlc: true,
    },
  })) as CellRow[];

  const incoming = toIncoming(args);
  const incomingHlc = encodeHlc(ctx.clampedHlc);
  const decisions = planCellMerge(
    existingByStudent(existingRows),
    incoming,
    incomingHlc,
  );

  // Admin saves may only CORRECT existing cells (no marks:create, row 12).
  if (
    ctx.tenant.role === "admin" &&
    decisions.some((decision) => decision.kind === "insert")
  ) {
    throw forbiddenError(
      "Admins correct existing entries; new cells originate from teachers.",
    );
  }

  const conflicts: PushConflict[] = [];
  const entryIds: Record<string, string> = {};
  const rowVersions: bigint[] = [];
  /** student id → canonical entry id, for the cells this save applied. */
  const appliedByStudent = new Map<string, string>();

  for (const decision of decisions) {
    const cell = decision.cell;
    if (decision.kind === "insert") {
      const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
      rowVersions.push(rowVersion);
      const data: Prisma.MarkEntryUncheckedCreateInput = {
        id: cell.entryId,
        instituteId: ctx.tenant.instituteId,
        testId: test.id,
        testSessionId: test.testSessionId,
        subjectId: test.subjectId,
        studentId: cell.studentId,
        obtainedMarks: cell.obtainedMarks,
        isAbsent: cell.isAbsent,
        remarks: cell.remarks,
        enteredBy: ctx.tenant.userId,
        version: 1,
        rowVersion,
        hlc: incomingHlc,
        createdBy: ctx.tenant.userId,
        updatedBy: ctx.tenant.userId,
      };
      await tx.markEntry.create({ data });
      entryIds[cell.entryId] = cell.entryId;
      appliedByStudent.set(cell.studentId, cell.entryId);
    } else if (decision.kind === "update") {
      const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
      rowVersions.push(rowVersion);
      await tx.markEntry.updateMany({
        where: { id: decision.id },
        data: {
          testId: test.id, // corrections keep the cell on the live test row
          obtainedMarks: cell.obtainedMarks,
          isAbsent: cell.isAbsent,
          remarks: cell.remarks,
          enteredBy: ctx.tenant.userId,
          ...syncUpdateStamp({
            rowVersion,
            hlc: ctx.clampedHlc,
            actor: ctx.tenant.userId,
          }),
        },
      });
      entryIds[cell.entryId] = decision.id;
      appliedByStudent.set(cell.studentId, decision.id);
      conflicts.push(
        await archiveCellConflict(tx, ctx, mutation, {
          entryId: decision.id,
          field: "obtained_marks",
          losingValue: {
            obtained_marks: decision.losing.obtainedMarks,
            is_absent: decision.losing.isAbsent,
            remarks: decision.losing.remarks,
          },
          losingHlc: decision.losing.hlc,
          winningHlc: incomingHlc,
        }),
      );
    } else if (decision.kind === "stale") {
      entryIds[cell.entryId] = decision.id;
      conflicts.push(
        await archiveCellConflict(tx, ctx, mutation, {
          entryId: decision.id,
          field: "obtained_marks",
          losingValue: {
            obtained_marks: cell.obtainedMarks,
            is_absent: cell.isAbsent,
            remarks: cell.remarks,
          },
          losingHlc: incomingHlc,
          winningHlc: decision.winningHlc,
        }),
      );
    } else {
      entryIds[cell.entryId] = decision.id;
    }
  }

  // ---- subject-roster drift: applied, but flagged (08 §6.3 exemption rule) --
  if (appliedByStudent.size > 0) {
    const enrollments = await tx.enrollment.findMany({
      where: {
        studentId: { in: [...appliedByStudent.keys()] },
        classId: test.classId,
        batchId: test.batchId,
        status: "active",
        ...(test.sectionId === null ? {} : { sectionId: test.sectionId }),
      },
      select: {
        id: true,
        studentId: true,
        studentSubjects: { select: { subjectId: true } },
      },
    });
    const enrolledInSubject = new Set(
      enrollments
        .filter((enrollment) =>
          isStudentEnrolledInSubject(
            new Set(enrollment.studentSubjects.map((row) => row.subjectId)),
            test.subjectId,
          ),
        )
        .map((enrollment) => enrollment.studentId),
    );
    for (const [studentId, appliedEntryId] of appliedByStudent) {
      if (enrolledInSubject.has(studentId)) continue;
      await tx.syncConflict.create({
        data: {
          id: newId(),
          instituteId: ctx.tenant.instituteId,
          tableName: "mark_entries",
          entityId: appliedEntryId,
          field: "roster_drift",
          losingValue: { student_id: studentId, test_id: test.id },
          losingHlc: incomingHlc,
          winningHlc: incomingHlc,
          losingMutationDeviceId: ctx.deviceId,
          losingMutationId: BigInt(mutation.mutationId),
        },
      });
    }
  }

  await writeAudit(tx, ctx.tenant, {
    action: "marks.entries.entered",
    entityType: "test",
    entityId: test.id,
    after: {
      test_session_id: test.testSessionId,
      subject_id: test.subjectId,
      cells: incoming.map((cell) => ({
        student_id: cell.studentId,
        obtained_marks: cell.obtainedMarks,
        is_absent: cell.isAbsent,
      })),
      applied: appliedByStudent.size,
      conflicts: conflicts.length,
    },
    source: "sync",
  });

  return {
    mutationId: mutation.mutationId,
    status: "applied",
    effects: {
      entryIds,
      rowVersions: rowVersions.map(toRowVersionString),
    },
    ...(conflicts.length > 0 ? { conflicts } : {}),
  };
};

registerRebaseHandler(ENTER_MARKS_MUTATION_TYPE, {
  handler: enterMarksHandler,
  opSchemas: [ENTER_MARKS_OP_SCHEMA],
  // READ COMMITTED per sync-decision §5 (not a money path) — see header note.
});
