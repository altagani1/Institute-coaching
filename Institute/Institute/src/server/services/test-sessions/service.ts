import type { Prisma } from "@prisma/client";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { asCivilDate, type CivilDate } from "@/lib/dates";
import { validateGradeBands } from "@/lib/marks";
import { hasPermission, type Permission } from "@/lib/permissions";
import { loadTeacherScope, type TeacherScope } from "@/server/dal/teacher-scope";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit/write-audit";
import { emitEvent } from "@/server/services/notifications/outbox";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import {
  allocateRowVersion,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";
import {
  bulkCreateTestsSchema,
  createTestSessionSchema,
  deleteTestSchema,
  updateTestSessionSchema,
  upsertTestSchema,
  type BulkCreateTestsInput,
  type CreateTestSessionInput,
  type DeleteTestInput,
  type UpdateTestSessionInput,
  type UpsertTestInput,
} from "@/features/test-sessions/schemas";

/**
 * Test-sessions domain service (08 §5, error prefix `TST`). Sessions and
 * tests are **Category R synced tables**: created/edited ONLINE-ONLY through
 * these Server-Action-called functions, pulled to teacher mirrors by the sync
 * engine — so every write allocates a `row_version` and stamps sync columns
 * inside its transaction (stamp.ts contract) and writes its ADR-6 audit row.
 *
 * Permissions (ADR-5 row 11): admin C R U D A; teacher C R U on **own** tests
 * (custom sessions only, scoped via `teacher_assignments`); receptionist R.
 * Per-test states are DERIVED at read time (scheduled → conducted → marks
 * entered) — `tests` stores no status column; publication is session-level
 * and owned by module 13's `publishResults`.
 */

/* -------------------------------------------------------------------------- *
 * Shared guards
 * -------------------------------------------------------------------------- */

function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

function civilToDbDate(civil: string): Date {
  return new Date(`${civil}T00:00:00.000Z`);
}

function dbDateToCivil(value: Date): CivilDate {
  return asCivilDate(value.toISOString().slice(0, 10));
}

interface SessionRow {
  id: string;
  status: string;
  sessionType: string;
  name: string;
  academicSessionId: string;
  gradingSchemeId: string;
  startDate: Date;
  endDate: Date;
  createdBy: string | null;
}

async function requireSession(
  tx: TenantTransaction,
  sessionId: string,
): Promise<SessionRow> {
  const session = await tx.testSession.findFirst({
    where: { id: sessionId },
    select: {
      id: true,
      status: true,
      sessionType: true,
      name: true,
      academicSessionId: true,
      gradingSchemeId: true,
      startDate: true,
      endDate: true,
      createdBy: true,
    },
  });
  if (session === null) {
    throw notFoundError("TST_NOT_FOUND", "This test session does not exist.");
  }
  return session;
}

/** Bands of a scheme, validated per 08 §5.1 → `TST_GRADE_BANDS_INVALID`. */
async function requireValidScheme(
  tx: TenantTransaction,
  gradingSchemeId: string,
): Promise<void> {
  const scheme = await tx.gradingScheme.findFirst({
    where: { id: gradingSchemeId },
    select: { id: true },
  });
  if (scheme === null) {
    throw new AppError(
      "TST_GRADING_INVALID",
      "The selected grading scheme does not exist.",
      404,
    );
  }
  const bands = await tx.gradingSchemeBand.findMany({
    where: { gradingSchemeId },
    select: { minPercentBp: true, maxPercentBp: true, grade: true },
  });
  const issues = validateGradeBands(bands);
  if (issues.length > 0) {
    throw new AppError(
      "TST_GRADE_BANDS_INVALID",
      "The grading scheme's bands are invalid.",
      422,
      { details: { issues } },
    );
  }
}

/**
 * Teacher ownership over a test group; `sectionId === null` (whole-class
 * test) is owned when the teacher is assigned to ANY section of the
 * class+batch for the subject — the same rule the sync buckets use.
 */
function teacherOwnsTestGroup(
  scope: TeacherScope,
  target: {
    classId: string;
    sectionId: string | null;
    batchId: string;
    subjectId: string;
  },
): boolean {
  return scope.groups.some(
    (group) =>
      group.classId === target.classId &&
      group.batchId === target.batchId &&
      group.subjectId === target.subjectId &&
      (target.sectionId === null || group.sectionId === target.sectionId),
  );
}

/* -------------------------------------------------------------------------- *
 * Sessions
 * -------------------------------------------------------------------------- */

export interface SessionResult {
  sessionId: string;
  alreadyExisted: boolean;
}

export async function createTestSession(
  ctx: TenantContext,
  rawInput: CreateTestSessionInput,
): Promise<SessionResult> {
  requirePermission(ctx, "test-sessions:create");
  const input = createTestSessionSchema.parse(rawInput);
  // Teachers may only open CUSTOM sessions (08 §5.1: "may create a custom
  // class test within an open custom session"); scheduling monthly/term
  // spines is an admin coordination act.
  if (ctx.role === "teacher" && input.sessionType !== "custom") {
    throw forbiddenError("Teachers may only create custom test sessions.");
  }

  return withTenantTransaction(ctx, async (tx) => {
    // Idempotent replay on the client-minted UUID (03 §7.2 regime 2).
    const replay = await tx.testSession.findFirst({
      where: { id: input.sessionId, deletedAt: {} },
      select: { id: true },
    });
    if (replay !== null) {
      return { sessionId: input.sessionId, alreadyExisted: true };
    }

    let academicSessionId = input.academicSessionId;
    if (academicSessionId === undefined) {
      const current = await tx.academicSession.findFirst({
        where: { isCurrent: true },
        select: { id: true },
      });
      if (current === null) {
        throw new AppError(
          "TST_NO_CURRENT_SESSION",
          "No current academic session is set — pick one explicitly.",
          409,
        );
      }
      academicSessionId = current.id;
    } else {
      const exists = await tx.academicSession.findFirst({
        where: { id: academicSessionId },
        select: { id: true },
      });
      if (exists === null) {
        throw notFoundError(
          "TST_NOT_FOUND",
          "The academic session does not exist.",
        );
      }
    }

    let gradingSchemeId = input.gradingSchemeId;
    if (gradingSchemeId === undefined) {
      const fallback = await tx.gradingScheme.findFirst({
        where: { isDefault: true },
        select: { id: true },
      });
      if (fallback === null) {
        throw new AppError(
          "TST_GRADING_INVALID",
          "No default grading scheme exists — pick one explicitly.",
          409,
        );
      }
      gradingSchemeId = fallback.id;
    }
    await requireValidScheme(tx, gradingSchemeId);

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    const sessionData = {
      id: input.sessionId,
      instituteId: ctx.instituteId,
      academicSessionId,
      name: input.name,
      sessionType: input.sessionType,
      gradingSchemeId,
      startDate: civilToDbDate(input.startDate),
      endDate: civilToDbDate(input.endDate),
      status: "draft",
      ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
    } as Prisma.TestSessionUncheckedCreateInput;
    await tx.testSession.create({ data: sessionData });

    await writeAudit(tx, ctx, {
      action: "test-sessions.session.created",
      entityType: "test_session",
      entityId: input.sessionId,
      after: {
        name: input.name,
        session_type: input.sessionType,
        academic_session_id: academicSessionId,
        grading_scheme_id: gradingSchemeId,
        start_date: input.startDate,
        end_date: input.endDate,
      },
    });

    return { sessionId: input.sessionId, alreadyExisted: false };
  });
}

/** Forward-only manual lifecycle (publish belongs to marks.publishResults). */
const STATUS_ORDER = ["draft", "scheduled", "ongoing", "completed", "published"];

export async function updateTestSession(
  ctx: TenantContext,
  rawInput: UpdateTestSessionInput,
): Promise<{ sessionId: string }> {
  requirePermission(ctx, "test-sessions:update");
  const input = updateTestSessionSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const session = await requireSession(tx, input.sessionId);
    if (ctx.role === "teacher" && session.createdBy !== ctx.userId) {
      throw forbiddenError("Teachers may only edit their own custom sessions.");
    }
    if (session.status === "published") {
      throw new AppError(
        "TST_ALREADY_PUBLISHED",
        "A published session is frozen — republishing goes through marks.",
        409,
      );
    }
    if (input.status !== undefined) {
      const from = STATUS_ORDER.indexOf(session.status);
      const to = STATUS_ORDER.indexOf(input.status);
      if (to < from) {
        throw new AppError(
          "TST_STATUS_INVALID",
          `Cannot move a session backwards from '${session.status}' to '${input.status}'.`,
          409,
        );
      }
    }
    if (input.gradingSchemeId !== undefined) {
      await requireValidScheme(tx, input.gradingSchemeId);
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.testSession.update({
      where: { id: session.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.gradingSchemeId !== undefined
          ? { gradingSchemeId: input.gradingSchemeId }
          : {}),
        ...(input.startDate !== undefined
          ? { startDate: civilToDbDate(input.startDate) }
          : {}),
        ...(input.endDate !== undefined
          ? { endDate: civilToDbDate(input.endDate) }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "test-sessions.session.updated",
      entityType: "test_session",
      entityId: session.id,
      before: { status: session.status, name: session.name },
      after: {
        status: input.status ?? session.status,
        name: input.name ?? session.name,
        grading_scheme_id: input.gradingSchemeId ?? session.gradingSchemeId,
      },
    });

    return { sessionId: session.id };
  });
}

/* -------------------------------------------------------------------------- *
 * Tests (the session matrix)
 * -------------------------------------------------------------------------- */

export interface TestUpsertResult {
  testId: string;
  created: boolean;
  /** Non-blocking `TST_DATE_CONFLICT` notes (08 §5.2 — warn, never block). */
  warnings: string[];
}

interface TestScopeInput {
  testSessionId: string;
  subjectId: string;
  classId: string;
  sectionId: string | null;
  batchId: string;
}

/** Structure references must exist (deterministic 404s, not FK noise). */
async function assertTestScopeRefs(
  tx: TenantTransaction,
  refs: TestScopeInput,
): Promise<void> {
  const [subject, cls, batch] = await Promise.all([
    tx.subject.findFirst({ where: { id: refs.subjectId }, select: { id: true } }),
    tx.class.findFirst({ where: { id: refs.classId }, select: { id: true } }),
    tx.batch.findFirst({ where: { id: refs.batchId }, select: { id: true } }),
  ]);
  if (subject === null) {
    throw notFoundError("TST_NOT_FOUND", "The subject does not exist.");
  }
  if (cls === null) {
    throw notFoundError("TST_NOT_FOUND", "The class does not exist.");
  }
  if (batch === null) {
    throw notFoundError("TST_NOT_FOUND", "The batch does not exist.");
  }
  if (refs.sectionId !== null) {
    const section = await tx.section.findFirst({
      where: { id: refs.sectionId, classId: refs.classId },
      select: { id: true },
    });
    if (section === null) {
      throw notFoundError(
        "TST_NOT_FOUND",
        "The section does not exist in this class.",
      );
    }
  }
}

async function assertTeacherMayTouchTest(
  tx: TenantTransaction,
  ctx: TenantContext,
  session: SessionRow,
  refs: TestScopeInput,
): Promise<void> {
  if (ctx.role !== "teacher") return;
  if (session.sessionType !== "custom") {
    throw forbiddenError(
      "Teachers may only manage tests inside custom sessions.",
    );
  }
  const scope = await loadTeacherScope(tx, ctx.userId);
  if (!teacherOwnsTestGroup(scope, refs)) {
    throw new AppError(
      "TST_NOT_ASSIGNED",
      "You are not assigned to this class/section/batch/subject.",
      403,
    );
  }
}

/** Same-day tests for the class(-section) — the non-blocking warning. */
async function dateConflictWarnings(
  tx: TenantTransaction,
  refs: TestScopeInput & { testDate: Date; excludeTestId: string },
): Promise<string[]> {
  const clash = await tx.test.findMany({
    where: {
      testSessionId: refs.testSessionId,
      classId: refs.classId,
      testDate: refs.testDate,
      id: { not: refs.excludeTestId },
      ...(refs.sectionId === null ? {} : {
        OR: [{ sectionId: refs.sectionId }, { sectionId: null }],
      }),
    },
    select: { id: true, subject: { select: { name: true } } },
  });
  return clash.map(
    (row) =>
      `TST_DATE_CONFLICT: '${row.subject.name}' is already scheduled for this ` +
      "class on the same date.",
  );
}

export async function upsertTest(
  ctx: TenantContext,
  rawInput: UpsertTestInput,
): Promise<TestUpsertResult> {
  const input = upsertTestSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const session = await requireSession(tx, input.testSessionId);
    if (session.status === "published" || session.status === "completed") {
      throw new AppError(
        "TST_SESSION_CLOSED",
        "Tests cannot be changed on a completed or published session.",
        409,
      );
    }

    let batchId = input.batchId;
    if (batchId === undefined) {
      const batch = await tx.batch.findFirst({
        where: { academicSessionId: session.academicSessionId, status: "active" },
        select: { id: true },
      });
      if (batch === null) {
        throw new AppError(
          "TST_NOT_FOUND",
          "The session's academic session has no active batch.",
          404,
        );
      }
      batchId = batch.id;
    }

    const refs: TestScopeInput = {
      testSessionId: session.id,
      subjectId: input.subjectId,
      classId: input.classId,
      sectionId: input.sectionId ?? null,
      batchId,
    };
    const existing = await tx.test.findFirst({
      where: { id: input.testId },
      select: { id: true, totalMarks: true },
    });
    requirePermission(
      ctx,
      existing === null ? "test-sessions:create" : "test-sessions:update",
    );
    await assertTestScopeRefs(tx, refs);
    await assertTeacherMayTouchTest(tx, ctx, session, refs);

    // Partial unique uq_tests_session_subject_group (WHERE deleted_at IS NULL).
    const duplicate = await tx.test.findFirst({
      where: {
        testSessionId: session.id,
        subjectId: refs.subjectId,
        classId: refs.classId,
        sectionId: refs.sectionId,
        batchId,
        id: { not: input.testId },
      },
      select: { id: true },
    });
    if (duplicate !== null) {
      throw new AppError(
        "TST_DUPLICATE_TEST",
        "This session already has a test for this subject and group.",
        409,
      );
    }

    if (input.paperId !== undefined && input.paperId !== null) {
      const paper = await tx.paper.findFirst({
        where: { id: input.paperId },
        select: { status: true },
      });
      if (paper === null || paper.status !== "finalized") {
        throw new AppError(
          "TST_PAPER_NOT_FINALIZED",
          "Only finalized papers can be attached to a test.",
          409,
        );
      }
    }

    let teacherId = input.teacherId;
    if (teacherId === undefined) {
      // Default from teacher_assignments for the group (08 §5.2).
      const assignment = await tx.teacherAssignment.findFirst({
        where: {
          subjectId: refs.subjectId,
          classId: refs.classId,
          batchId,
          ...(refs.sectionId === null ? {} : { sectionId: refs.sectionId }),
        },
        select: { teacherId: true },
      });
      teacherId = assignment?.teacherId ?? null;
    } else if (teacherId !== null) {
      const teacher = await tx.teacher.findFirst({
        where: { id: teacherId },
        select: { id: true },
      });
      if (teacher === null) {
        throw notFoundError("TST_NOT_FOUND", "The teacher does not exist.");
      }
    }

    const testDate = civilToDbDate(input.testDate);
    const warnings = await dateConflictWarnings(tx, {
      ...refs,
      testDate,
      excludeTestId: input.testId,
    });

    if (existing === null) {
      const testNo = await allocateBusinessNumber(tx, ctx.instituteId, "test", {
        prefix: "TST-",
        padWidth: 4,
      });
      const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
      const testData = {
        id: input.testId,
        instituteId: ctx.instituteId,
        testSessionId: session.id,
        testNo,
        subjectId: refs.subjectId,
        classId: refs.classId,
        sectionId: refs.sectionId,
        batchId,
        teacherId,
        paperId: input.paperId ?? null,
        testDate,
        durationMinutes: input.durationMinutes,
        totalMarks: input.totalMarks,
        passingMarks: input.passingMarks ?? null,
        ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      } as Prisma.TestUncheckedCreateInput;
      await tx.test.create({ data: testData });
      await writeAudit(tx, ctx, {
        action: "test-sessions.test.created",
        entityType: "test",
        entityId: input.testId,
        after: {
          test_session_id: session.id,
          subject_id: refs.subjectId,
          class_id: refs.classId,
          section_id: refs.sectionId,
          batch_id: batchId,
          teacher_id: teacherId,
          test_date: input.testDate,
          total_marks: input.totalMarks,
        },
      });
      // 08 §8: `test-sessions.test.scheduled` → teacher in-app.
      if (teacherId !== null) {
        await emitEvent(tx, ctx.instituteId, {
          eventType: "test-sessions.test.scheduled",
          entityType: "test",
          entityId: input.testId,
          payload: {
            testId: input.testId,
            teacherId,
            sessionName: session.name,
            testDate: input.testDate,
          },
          dedupeKey: `test-sessions.test.scheduled:${input.testId}`,
        });
      }
      return { testId: input.testId, created: true, warnings };
    }

    // Edit path: shrinking total_marks below already-entered marks is blocked
    // until the offending entries are resolved (08 §5.1 edge case).
    if (input.totalMarks < existing.totalMarks) {
      const violations = await tx.markEntry.findMany({
        where: { testId: existing.id, obtainedMarks: { gt: input.totalMarks } },
        select: {
          studentId: true,
          obtainedMarks: true,
          student: { select: { fullName: true } },
        },
      });
      if (violations.length > 0) {
        throw new AppError(
          "TST_TOTAL_MARKS_CONFLICT",
          "Existing mark entries exceed the new total — fix them first.",
          409,
          {
            details: {
              violations: violations.map((row) => ({
                studentId: row.studentId,
                studentName: row.student.fullName,
                obtainedMarks: row.obtainedMarks,
              })),
            },
          },
        );
      }
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.test.update({
      where: { id: existing.id },
      data: {
        teacherId,
        paperId: input.paperId ?? null,
        testDate,
        durationMinutes: input.durationMinutes,
        totalMarks: input.totalMarks,
        passingMarks: input.passingMarks ?? null,
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "test-sessions.test.updated",
      entityType: "test",
      entityId: existing.id,
      before: { total_marks: existing.totalMarks },
      after: {
        total_marks: input.totalMarks,
        test_date: input.testDate,
        teacher_id: teacherId,
      },
    });
    return { testId: existing.id, created: false, warnings };
  });
}

export interface BulkCreateResult {
  createdTestIds: string[];
  skippedSubjectIds: string[];
  warnings: string[];
}

/**
 * "Add all subjects for class 9th-A": one test per subject taught in the
 * group (from `teacher_assignments`), skipping subjects that already have a
 * test for the partial-unique key. One transaction — all or nothing.
 */
export async function bulkCreateTests(
  ctx: TenantContext,
  rawInput: BulkCreateTestsInput,
): Promise<BulkCreateResult> {
  requirePermission(ctx, "test-sessions:create");
  const input = bulkCreateTestsSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const session = await requireSession(tx, input.testSessionId);
    if (session.status === "published" || session.status === "completed") {
      throw new AppError(
        "TST_SESSION_CLOSED",
        "Tests cannot be added to a completed or published session.",
        409,
      );
    }

    let batchId = input.batchId;
    if (batchId === undefined) {
      const batch = await tx.batch.findFirst({
        where: { academicSessionId: session.academicSessionId, status: "active" },
        select: { id: true },
      });
      if (batch === null) {
        throw new AppError(
          "TST_NOT_FOUND",
          "The session's academic session has no active batch.",
          404,
        );
      }
      batchId = batch.id;
    }
    const sectionId = input.sectionId ?? null;

    const assignments = await tx.teacherAssignment.findMany({
      where: {
        classId: input.classId,
        batchId,
        ...(sectionId === null ? {} : { sectionId }),
      },
      select: { subjectId: true, teacherId: true },
    });
    const subjectIds = [...new Set(assignments.map((a) => a.subjectId))];
    if (subjectIds.length === 0) {
      throw new AppError(
        "TST_NO_SUBJECTS",
        "No subjects are assigned to this group — assign teachers first.",
        409,
      );
    }
    for (const subjectId of subjectIds) {
      await assertTeacherMayTouchTest(tx, ctx, session, {
        testSessionId: session.id,
        subjectId,
        classId: input.classId,
        sectionId,
        batchId,
      });
    }

    const existing = await tx.test.findMany({
      where: {
        testSessionId: session.id,
        classId: input.classId,
        sectionId,
        batchId,
        subjectId: { in: subjectIds },
      },
      select: { subjectId: true },
    });
    const taken = new Set(existing.map((row) => row.subjectId));

    const createdTestIds: string[] = [];
    const skippedSubjectIds: string[] = [];
    const warnings: string[] = [];
    for (const subjectId of subjectIds) {
      if (taken.has(subjectId)) {
        skippedSubjectIds.push(subjectId);
        continue;
      }
      const testId = input.testIdsBySubject[subjectId];
      if (testId === undefined) {
        skippedSubjectIds.push(subjectId);
        continue;
      }
      const result = await upsertTestInTx(tx, ctx, session, {
        testId,
        subjectId,
        classId: input.classId,
        sectionId,
        batchId,
        teacherId:
          assignments.find((a) => a.subjectId === subjectId)?.teacherId ?? null,
        testDate: input.testDate,
        durationMinutes: input.durationMinutes,
        totalMarks: input.totalMarks,
        passingMarks: input.passingMarks ?? null,
      });
      createdTestIds.push(result.testId);
      warnings.push(...result.warnings);
    }

    return { createdTestIds, skippedSubjectIds, warnings };
  });
}

/** Create-only core shared by {@link bulkCreateTests} (already in a tx). */
async function upsertTestInTx(
  tx: TenantTransaction,
  ctx: TenantContext,
  session: SessionRow,
  input: {
    testId: string;
    subjectId: string;
    classId: string;
    sectionId: string | null;
    batchId: string;
    teacherId: string | null;
    testDate: string;
    durationMinutes: number;
    totalMarks: number;
    passingMarks: number | null;
  },
): Promise<{ testId: string; warnings: string[] }> {
  const refs: TestScopeInput = {
    testSessionId: session.id,
    subjectId: input.subjectId,
    classId: input.classId,
    sectionId: input.sectionId,
    batchId: input.batchId,
  };
  await assertTestScopeRefs(tx, refs);
  const testDate = civilToDbDate(input.testDate);
  const warnings = await dateConflictWarnings(tx, {
    ...refs,
    testDate,
    excludeTestId: input.testId,
  });
  const testNo = await allocateBusinessNumber(tx, ctx.instituteId, "test", {
    prefix: "TST-",
    padWidth: 4,
  });
  const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
  const testData = {
    id: input.testId,
    instituteId: ctx.instituteId,
    testSessionId: session.id,
    testNo,
    subjectId: input.subjectId,
    classId: input.classId,
    sectionId: input.sectionId,
    batchId: input.batchId,
    teacherId: input.teacherId,
    testDate,
    durationMinutes: input.durationMinutes,
    totalMarks: input.totalMarks,
    passingMarks: input.passingMarks,
    ...syncCreateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
  } as Prisma.TestUncheckedCreateInput;
  await tx.test.create({ data: testData });
  await writeAudit(tx, ctx, {
    action: "test-sessions.test.created",
    entityType: "test",
    entityId: input.testId,
    after: {
      test_session_id: session.id,
      subject_id: input.subjectId,
      class_id: input.classId,
      section_id: input.sectionId,
      batch_id: input.batchId,
      total_marks: input.totalMarks,
      test_date: input.testDate,
    },
  });
  if (input.teacherId !== null) {
    await emitEvent(tx, ctx.instituteId, {
      eventType: "test-sessions.test.scheduled",
      entityType: "test",
      entityId: input.testId,
      payload: {
        testId: input.testId,
        teacherId: input.teacherId,
        sessionName: session.name,
        testDate: input.testDate,
      },
      dedupeKey: `test-sessions.test.scheduled:${input.testId}`,
    });
  }
  return { testId: input.testId, warnings };
}

/** Soft delete, blocked while mark entries exist (`TST_HAS_MARKS`). */
export async function deleteTest(
  ctx: TenantContext,
  rawInput: DeleteTestInput,
): Promise<{ testId: string }> {
  requirePermission(ctx, "test-sessions:delete");
  const input = deleteTestSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const test = await tx.test.findFirst({
      where: { id: input.testId },
      select: { id: true, testSessionId: true },
    });
    if (test === null) {
      throw notFoundError("TST_NOT_FOUND", "This test does not exist.");
    }
    const entries = await tx.markEntry.count({ where: { testId: test.id } });
    if (entries > 0) {
      throw new AppError(
        "TST_HAS_MARKS",
        "This test has mark entries — it can no longer be deleted.",
        409,
      );
    }
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.test.update({
      where: { id: test.id },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "test-sessions.test.deleted",
      entityType: "test",
      entityId: test.id,
      after: { test_session_id: test.testSessionId },
    });
    return { testId: test.id };
  });
}

export { dbDateToCivil as testSessionDbDateToCivil };
