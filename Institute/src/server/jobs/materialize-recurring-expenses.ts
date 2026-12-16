import "server-only";

import { revalidateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import type { TenantContext } from "@/server/db/tenant";
import { materializeRecurringExpensesFor } from "@/server/services/expenses/recurring.service";
import { localClock } from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  JOB_ACTOR_ID,
  jobPlatformContext,
  listActiveInstitutes,
} from "@/server/jobs/job-runs";
import { childLogger } from "@/server/logger";

/**
 * `materialize-recurring-expenses` (09 §5.2 cron catalog; 08 §2.2): hourly
 * Vercel Cron tick, gated to each institute's LOCAL 06:00 (ADR-8). Per gated
 * institute, one `job_runs` claim per `'YYYY-MM'` period, then the
 * expenses-service materialization core generates this period's vouchers —
 * pre-filled, `status='recorded'`, awaiting the admin approval review where
 * variable figures (electricity, gas) are corrected.
 *
 * Idempotency is layered: the template `last_generated_period` watermark
 * (same-transaction, 02 §7.3) makes voucher generation exactly-once even if
 * the run ledger is wiped; `job_runs` makes re-ticks free. A failed
 * institute never blocks the others — its period re-attempts next tick.
 */

export const MATERIALIZE_RECURRING_EXPENSES_JOB_KEY =
  "materialize-recurring-expenses";

/** Local hour the daily generation targets (09 §5.2 catalog row). */
const TARGET_LOCAL_HOUR = 6;

export interface MaterializeRunStats {
  institutesGated: number;
  institutesProcessed: number;
  institutesSkipped: number;
  institutesFailed: number;
  vouchersCreated: number;
}

export interface MaterializeRunOptions {
  /** Clock seam for tests. */
  now?: Date;
  /** Bypass the local-06:00 gate (manual re-runs, tests). */
  force?: boolean;
  requestId?: string;
}

/** Synthetic tenant context for cron-driven service writes (RLS applies). */
function jobContextFor(instituteId: string, requestId: string): TenantContext {
  return { instituteId, userId: JOB_ACTOR_ID, role: "admin", requestId };
}

export async function runMaterializeRecurringExpenses(
  options: MaterializeRunOptions = {},
): Promise<MaterializeRunStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({
    requestId,
    surface: MATERIALIZE_RECURRING_EXPENSES_JOB_KEY,
  });

  const institutes = await listActiveInstitutes(platformCtx);
  const gated = institutes
    .map((institute) => ({
      ...institute,
      clock: localClock(now, institute.timezone),
    }))
    .filter(
      (institute) =>
        options.force === true || institute.clock.hour === TARGET_LOCAL_HOUR,
    );

  const stats: MaterializeRunStats = {
    institutesGated: gated.length,
    institutesProcessed: 0,
    institutesSkipped: 0,
    institutesFailed: 0,
    vouchersCreated: 0,
  };

  for (const institute of gated) {
    const localToday = institute.clock.date;
    const periodKey = institute.clock.monthKey;

    const { runId } = await claimJobRun(
      platformCtx,
      MATERIALIZE_RECURRING_EXPENSES_JOB_KEY,
      institute.instituteId,
      periodKey,
    );
    if (runId === null) {
      stats.institutesSkipped += 1;
      continue;
    }

    try {
      const result = await materializeRecurringExpensesFor(
        jobContextFor(institute.instituteId, requestId),
        localToday,
      );
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: {
          vouchersCreated: result.vouchersCreated,
          templatesConsidered: result.templatesConsidered,
        },
      });
      stats.institutesProcessed += 1;
      stats.vouchersCreated += result.vouchersCreated;
      if (result.vouchersCreated > 0) {
        // Route-handler surface → revalidateTag(tag, 'max') (Next 16 brief §4).
        revalidateTag(cacheTagFor("expenses", institute.instituteId), "max");
      }
    } catch (error) {
      stats.institutesFailed += 1;
      log.error(
        { err: error, instituteId: institute.instituteId, periodKey },
        "recurring-expense materialization failed",
      );
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return stats;
}
