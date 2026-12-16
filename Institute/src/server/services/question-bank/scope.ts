import "server-only";

import { forbiddenError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import { loadTeacherScope } from "@/server/dal/teacher-scope";
import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";

/**
 * Question-bank authorization (ADR-5 row 10): admin C R U D; teacher C R U D
 * **scoped to own subjects** via `teacher_assignments`; receptionist none.
 * Every service entry point runs {@link requireQuestionBankPermission} first
 * (necessary), then resolves the subject scope inside its transaction
 * (sufficient) — reads filter by it, writes assert against it.
 */

export function requireQuestionBankPermission(
  ctx: TenantContext,
  permission: Permission,
): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

/** `null` = unrestricted (admin); a set = teacher's assigned subject ids. */
export type SubjectScope = ReadonlySet<string> | null;

export async function resolveSubjectScope(
  tx: TenantTransaction,
  ctx: TenantContext,
): Promise<SubjectScope> {
  if (ctx.role !== "teacher") return null;
  const scope = await loadTeacherScope(tx, ctx.userId);
  return scope.subjectIds;
}

/**
 * Write-path gate: uniform denial that does not reveal whether the subject
 * exists (mirrors `assertTeacherOwns`).
 */
export function assertSubjectInScope(
  scope: SubjectScope,
  subjectId: string,
): void {
  if (scope !== null && !scope.has(subjectId)) {
    throw forbiddenError("You are not assigned to this subject.");
  }
}

/** Read-path predicate builder: Prisma `subjectId` filter for the scope. */
export function subjectScopeFilter(
  scope: SubjectScope,
  requested?: string,
): { in: string[] } | string | undefined {
  if (scope === null) return requested;
  if (requested !== undefined) {
    // Requesting an out-of-scope subject yields an empty (not leaked) list.
    return scope.has(requested) ? requested : { in: [] };
  }
  return { in: [...scope] };
}
