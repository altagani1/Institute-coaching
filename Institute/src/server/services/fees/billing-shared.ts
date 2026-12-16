import { toCivilDate, type CivilDate } from "@/lib/dates";
import { forbiddenError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import type { TenantContext } from "@/server/db/tenant";

/**
 * Shared plumbing for the billing engine (fees module, 08 §1). Kept free of
 * request-context imports so services run identically under Server Actions,
 * sync rebase handlers and cron jobs (03 §1.3 single services layer).
 */

/**
 * System actor for scheduled-job writes (cron ticks have no user) — the SAME
 * sentinel as `src/server/jobs/job-runs.ts`'s `JOB_ACTOR_ID`, duplicated here
 * so the services layer never imports from the jobs layer. audit_logs carries
 * no FK on actor_id, so the fixed UUID is a safe, greppable sentinel.
 */
export const SYSTEM_ACTOR_ID = "00000000-0000-7000-8000-000000000000";

/**
 * TenantContext for a cron job acting inside one institute (RLS tenancy
 * fully applies — the GUCs come from this context). Billing job entry points
 * are authenticated by CRON_SECRET at the route; the synthetic 'admin' role
 * mirrors the other cron jobs' convention (`jobContextFor`).
 */
export function jobTenantContext(
  instituteId: string,
  requestId: string,
): TenantContext {
  return { instituteId, userId: SYSTEM_ACTOR_ID, role: "admin", requestId };
}

/** ADR-5 base-permission gate (students-service precedent — DAL-free). */
export function requirePermission(
  ctx: TenantContext,
  permission: Permission,
): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

/** Civil 'YYYY-MM-DD' → the UTC-midnight Date Prisma stores in a DATE column. */
export function civilToDbDate(value: CivilDate): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** Prisma DATE column value → civil 'YYYY-MM-DD' (UTC-midnight round-trip). */
export function dbDateToCivil(value: Date): CivilDate {
  return toCivilDate(value, "UTC");
}

// Domain events: billing emits through the notifications engine's single
// outbox writer — `emitEvent` from `@/server/services/notifications/outbox`
// (09 §3; the Stage-E inline helper that lived here was folded into it).
