import "server-only";

import { revalidateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { lateFeesGateOpen, localClock } from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
  listActiveInstitutes,
} from "@/server/jobs/job-runs";
import { applyLateFeesForInstitute } from "@/server/services/fees/billing-late-fees";
import { childLogger } from "@/server/logger";

/**
 * `apply-late-fees` (09 §5.2 cron catalog; 08 §1.9): hourly Vercel Cron
 * tick, gated to each institute's LOCAL hour 1 (the 01:30 tick, after the
 * dues job). Per gated institute, one `job_runs` claim per LOCAL-DATE period
 * key, then the late-fee core turns active `late_fee_rules` into `fine`
 * invoice lines on overdue invoices.
 *
 * Idempotency: `uq_late_fee_applications_invoice_id_rule_id_applied_on` is
 * the domain constraint (one application per invoice+rule+day; fixed/percent
 * rules once ever); `job_runs(local date)` makes re-ticks free. `per_day`
 * accrual is computed by difference, so a day lost to an outage is caught up
 * by the next run without breaching `cap_paisa`.
 */

export const APPLY_LATE_FEES_JOB_KEY = "apply-late-fees";

export interface LateFeesJobStats {
  institutesGated: number;
  institutesProcessed: number;
  institutesSkipped: number;
  institutesFailed: number;
  finesApplied: number;
}

export interface LateFeesJobOptions {
  now?: Date;
  /** Bypass the local-hour gate (manual re-runs, tests). */
  force?: boolean;
  requestId?: string;
}

export async function runApplyLateFees(
  options: LateFeesJobOptions = {},
): Promise<LateFeesJobStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({ requestId, surface: APPLY_LATE_FEES_JOB_KEY });

  const institutes = await listActiveInstitutes(platformCtx);
  const gated = institutes
    .map((institute) => ({
      institute,
      clock: localClock(now, institute.timezone),
    }))
    .filter(({ clock }) => options.force === true || lateFeesGateOpen(clock));

  const stats: LateFeesJobStats = {
    institutesGated: gated.length,
    institutesProcessed: 0,
    institutesSkipped: 0,
    institutesFailed: 0,
    finesApplied: 0,
  };

  for (const { institute, clock } of gated) {
    const periodKey = clock.date; // one run per institute-local day
    const { runId } = await claimJobRun(
      platformCtx,
      APPLY_LATE_FEES_JOB_KEY,
      institute.instituteId,
      periodKey,
    );
    if (runId === null) {
      stats.institutesSkipped += 1;
      continue;
    }

    try {
      const result = await applyLateFeesForInstitute(
        institute.instituteId,
        clock.date,
        requestId,
      );
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: { ...result },
      });
      stats.institutesProcessed += 1;
      stats.finesApplied += result.finesApplied;
      if (result.finesApplied > 0) {
        revalidateTag(cacheTagFor("fees", institute.instituteId, "summary"), "max");
        revalidateTag(
          cacheTagFor("fees", institute.instituteId, "defaulters"),
          "max",
        );
      }
    } catch (error) {
      stats.institutesFailed += 1;
      log.error(
        { err: error, instituteId: institute.instituteId, periodKey },
        "late-fee application failed",
      );
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return stats;
}
