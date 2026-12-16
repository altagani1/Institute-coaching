import "server-only";

import { cache } from "react";

import { AppError, forbiddenError } from "@/lib/errors";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";

/**
 * Teacher data-scoping (04 §3.2, ADR-5 "(own)" cells): scope is data-driven,
 * resolved from `teacher_assignments` (teacher × class × section × batch ×
 * subject). Every teacher-role read appends the scope predicate; every
 * teacher-role write asserts `assertTeacherOwns` before the service proceeds.
 * Soft-deleted assignments are excluded by the tenant client's default
 * `deletedAt: null` filter, so revoking an assignment revokes scope
 * immediately.
 */

export interface TeacherScopeGroup {
  classId: string;
  sectionId: string;
  batchId: string;
  subjectId: string;
}

export interface TeacherScope {
  /** `null` when the user has no (live) teacher row — scope is empty. */
  teacherId: string | null;
  groups: readonly TeacherScopeGroup[];
  /** Distinct assigned subject ids (question-bank "own subjects" checks). */
  subjectIds: ReadonlySet<string>;
}

/** Pure constructor — unit-testable without a database. */
export function buildTeacherScope(
  teacherId: string | null,
  assignments: readonly TeacherScopeGroup[],
): TeacherScope {
  return {
    teacherId,
    groups: assignments.map((a) => ({
      classId: a.classId,
      sectionId: a.sectionId,
      batchId: a.batchId,
      subjectId: a.subjectId,
    })),
    subjectIds: new Set(assignments.map((a) => a.subjectId)),
  };
}

/**
 * Load the scope inside an existing tenant transaction — the form services
 * use (03 §5: only services open transactions; DAL modules accept the tx).
 */
export async function loadTeacherScope(
  tx: TenantTransaction,
  userId: string,
): Promise<TeacherScope> {
  const teacher = await tx.teacher.findFirst({
    where: { userId },
    select: { id: true },
  });
  if (teacher === null) return buildTeacherScope(null, []);

  const assignments = await tx.teacherAssignment.findMany({
    where: { teacherId: teacher.id },
    select: {
      classId: true,
      sectionId: true,
      batchId: true,
      subjectId: true,
    },
  });
  return buildTeacherScope(teacher.id, assignments);
}

/**
 * Request-level resolver for RSC reads: opens its own read transaction and is
 * memoized with React `cache()`. The memo key is the `ctx` object identity —
 * `buildTenantContext()` is itself `cache()`d, so all queries in one request
 * share one context object and pay for this lookup once (04 §3.2).
 *
 * Only meaningful for the teacher role; any other role is a programming
 * error surfaced as `PERM_FORBIDDEN` (admin/receptionist reads are scoped by
 * permission, not assignments).
 */
export const resolveTeacherScope = cache(
  async (ctx: TenantContext): Promise<TeacherScope> => {
    if (ctx.role !== "teacher") {
      throw new AppError(
        "PERM_FORBIDDEN",
        "Teacher scope is only defined for the teacher role.",
        403,
      );
    }
    return withTenantTransaction(ctx, (tx) => loadTeacherScope(tx, ctx.userId));
  },
);

export interface TeacherOwnershipTarget {
  classId: string;
  sectionId: string;
  batchId: string;
  /** When present, the assignment must also cover this subject. */
  subjectId?: string;
}

/** True when some assignment covers the (class, section, batch[, subject]). */
export function teacherOwns(
  scope: TeacherScope,
  target: TeacherOwnershipTarget,
): boolean {
  return scope.groups.some(
    (g) =>
      g.classId === target.classId &&
      g.sectionId === target.sectionId &&
      g.batchId === target.batchId &&
      (target.subjectId === undefined || g.subjectId === target.subjectId),
  );
}

/**
 * Write-path gate (04 §3.2): throws `PERM_FORBIDDEN` when the teacher is not
 * assigned to the target group. The failure is uniform — it does not reveal
 * whether the group exists.
 */
export function assertTeacherOwns(
  scope: TeacherScope,
  target: TeacherOwnershipTarget,
): void {
  if (!teacherOwns(scope, target)) {
    throw forbiddenError(
      "You are not assigned to this class/section/batch" +
        (target.subjectId !== undefined ? "/subject" : "") +
        ".",
    );
  }
}
