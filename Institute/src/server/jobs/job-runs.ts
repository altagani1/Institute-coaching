import "server-only";

import type { Prisma } from "@prisma/client";

import { newId } from "@/lib/ids";
import { withPlatformTransaction, type PlatformContext } from "@/server/db/rls";

/**
 * `job_runs` ledger helpers (09 §5.1/§2.2) — the shared claim/complete
 * pattern every `GET /api/v1/cron/<job_key>` tick uses:
 *
 * - Jobs are idempotent by DOMAIN constraint (unique keys, watermarks);
 *   `job_runs` is observability + the hourly-gate lock on top.
 * - `uq_job_runs_job_key_institute_id_period_key` makes re-ticks no-ops: a
 *   `succeeded` run blocks re-processing; a `failed`/stale run is re-claimed
 *   (crons have no retries — the NEXT tick re-attempts any period lacking a
 *   succeeded run).
 * - Cron handlers have no user session; ledger writes run under the platform
 *   transaction (`app.role = 'super_admin'`, which every RLS policy pair
 *   honors) with the fixed {@link JOB_ACTOR_ID} actor. Per-institute domain
 *   work runs inside `withTenantTransaction` using a synthetic admin context
 *   (see `jobContextFor`), so RLS tenancy still applies to the real writes.
 */

/** Synthetic actor for cron-initiated writes (audit `actor_id`; no user FK). */
export const JOB_ACTOR_ID = "00000000-0000-7000-8000-000000000000";

export function jobPlatformContext(requestId: string): PlatformContext {
  return { userId: JOB_ACTOR_ID, requestId };
}

export type JobRunStatus = "running" | "succeeded" | "failed";

export interface ClaimedJobRun {
  /** `null` when the (job, institute, period) already succeeded or is running. */
  runId: string | null;
}

/**
 * Claim a `(jobKey, instituteId, periodKey)` run. Returns the run id when
 * this invocation owns the period, `null` when a succeeded/running row
 * already holds it. A previously `failed` run is re-claimed in place.
 */
export async function claimJobRun(
  ctx: PlatformContext,
  jobKey: string,
  instituteId: string,
  periodKey: string,
): Promise<ClaimedJobRun> {
  return withPlatformTransaction(ctx, async (tx) => {
    const id = newId();
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO job_runs (id, job_key, institute_id, period_key, status, started_at)
      VALUES (${id}::uuid, ${jobKey}, ${instituteId}::uuid, ${periodKey}, 'running', now())
      ON CONFLICT (job_key, institute_id, period_key) DO NOTHING
      RETURNING id`;
    if (inserted[0] !== undefined) return { runId: inserted[0].id };

    // Existing row: re-claim only if the previous attempt failed.
    const reclaimed = await tx.$queryRaw<{ id: string }[]>`
      UPDATE job_runs
         SET status = 'running', started_at = now(), error = NULL
       WHERE job_key = ${jobKey}
         AND institute_id = ${instituteId}::uuid
         AND period_key = ${periodKey}
         AND status = 'failed'
      RETURNING id`;
    return { runId: reclaimed[0]?.id ?? null };
  });
}

/** Mark a claimed run finished (stats recorded on success, error on failure). */
export async function finishJobRun(
  ctx: PlatformContext,
  runId: string,
  outcome:
    | { status: "succeeded"; stats?: Prisma.InputJsonValue }
    | { status: "failed"; error: string },
): Promise<void> {
  await withPlatformTransaction(ctx, async (tx) => {
    await tx.jobRun.updateMany({
      where: { id: runId },
      data: {
        status: outcome.status,
        finishedAt: new Date(),
        ...(outcome.status === "succeeded"
          ? { stats: outcome.stats ?? {} }
          : { error: outcome.error.slice(0, 2000) }),
      },
    });
  });
}

/* -------------------------------------------------------------------------- *
 * Hourly timezone gate (09 §5.1, ADR-8)
 * -------------------------------------------------------------------------- */

export interface GatedInstitute {
  instituteId: string;
  timezone: string;
}

/** Active institutes + their IANA timezones (platform read, one query). */
export async function listActiveInstitutes(
  ctx: PlatformContext,
): Promise<GatedInstitute[]> {
  return withPlatformTransaction(ctx, async (tx) => {
    const rows = await tx.institute.findMany({
      where: { status: "active" },
      select: { id: true, settings: { select: { timezone: true } } },
    });
    return rows.map((row) => ({
      instituteId: row.id,
      timezone: row.settings?.timezone ?? "Asia/Karachi",
    }));
  });
}

// (Local-hour computation lives in `src/server/jobs/gate.ts` — `localClock`.)
