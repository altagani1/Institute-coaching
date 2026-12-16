import type { TenantContext } from "@/server/db/tenant";

/**
 * Engine actor plumbing. The dispatcher/deliverers run without a user
 * session (cron / QStash callers, authenticated at the route). Per-institute
 * work still runs under `withTenantTransaction` with a synthetic admin
 * context so RLS tenancy fully applies — the same convention as the billing
 * jobs (`jobTenantContext`); the sentinel matches `JOB_ACTOR_ID`.
 */

/** Sentinel actor for engine-initiated writes (audit-greppable, no user FK). */
export const SYSTEM_ACTOR_ID = "00000000-0000-7000-8000-000000000000";

export function engineTenantContext(
  instituteId: string,
  requestId: string,
): TenantContext {
  return { instituteId, userId: SYSTEM_ACTOR_ID, role: "admin", requestId };
}
