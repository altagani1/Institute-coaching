import "server-only";

import { revalidateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { AppError } from "@/lib/errors";
import {
  localClock,
  monthKeyToPeriod,
  monthlyCloseGateOpen,
  previousMonthKey,
} from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
} from "@/server/jobs/job-runs";
import { listBillingInstitutes } from "@/server/jobs/generate-monthly-dues";
import {
  closeFinancePeriodForInstitute,
  emitCloseBlocked,
  type CloseViolation,
} from "@/server/services/fees/billing-periods";
import { childLogger } from "@/server/logger";

/**
 * `monthly-close` (09 §5.2 cron catalog; 08 §2.2/§2.5): hourly Vercel Cron
 * tick, gated to each institute's LOCAL hour 2; the period settled is the
 * PRIOR month. `job_runs('YYYY-MM' of the closed period)` keeps succeeded
 * months out; a close BLOCKED by reconciliation (`FEE_RECONCILIATION_FAILED`
 * — unresolved held payments, unapproved vouchers, paid/allocation drift) is
 * recorded as a failed run + an admin alert event and re-attempted by the
 * next day's gated tick — skip + alert, never force (08 §2.5).
 *
 * Institutes provisioned after the period ended are skipped: there is no
 * month of theirs to close.
 */

export const MONTHLY_CLOSE_JOB_KEY = "monthly-close";

export interface MonthlyCloseJobStats {
  institutesGated: number;
  institutesClosed: number;
  institutesSkipped: number;
  institutesBlocked: number;
  institutesFailed: number;
}

export interface MonthlyCloseJobOptions {
  now?: Date;
  /** Bypass the local-hour gate (manual re-runs, tests). */
  force?: boolean;
  requestId?: string;
}

export async function runMonthlyClose(
  options: MonthlyCloseJobOptions = {},
): Promise<MonthlyCloseJobStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({ requestId, surface: MONTHLY_CLOSE_JOB_KEY });

  const institutes = await listBillingInstitutes(platformCtx);
  const gated = institutes
    .map((institute) => ({
      institute,
      clock: localClock(now, institute.timezone),
    }))
    .filter(({ clock }) => options.force === true || monthlyCloseGateOpen(clock));

  const stats: MonthlyCloseJobStats = {
    institutesGated: gated.length,
    institutesClosed: 0,
    institutesSkipped: 0,
    institutesBlocked: 0,
    institutesFailed: 0,
  };

  for (const { institute, clock } of gated) {
    const periodKey = previousMonthKey(clock.monthKey);
    const period = monthKeyToPeriod(periodKey);

    // Nothing to close for institutes born after the period ended.
    const periodEndsBefore = new Date(`${clock.monthKey}-01T00:00:00.000Z`);
    if (institute.createdAt >= periodEndsBefore) {
      stats.institutesSkipped += 1;
      continue;
    }

    const { runId } = await claimJobRun(
      platformCtx,
      MONTHLY_CLOSE_JOB_KEY,
      institute.instituteId,
      periodKey,
    );
    if (runId === null) {
      stats.institutesSkipped += 1;
      continue;
    }

    try {
      const result = await closeFinancePeriodForInstitute(
        institute.instituteId,
        period,
        institute.timezone,
        requestId,
      );
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: {
          summary: result.summary,
          warnings: result.warnings.map((warning) => warning.check),
        },
      });
      stats.institutesClosed += 1;
      revalidateTag(cacheTagFor("reports", institute.instituteId, "pl"), "max");
      revalidateTag(cacheTagFor("fees", institute.instituteId, "summary"), "max");
      revalidateTag(cacheTagFor("expenses", institute.instituteId, "summary"), "max");
    } catch (error) {
      // Closed by an admin action before the tick — the period is settled.
      if (error instanceof AppError && error.code === "FEE_PERIOD_CLOSED") {
        await finishJobRun(platformCtx, runId, {
          status: "succeeded",
          stats: { alreadyClosed: true },
        });
        stats.institutesSkipped += 1;
        continue;
      }
      const blocked =
        error instanceof AppError && error.code === "FEE_RECONCILIATION_FAILED";
      if (blocked) {
        stats.institutesBlocked += 1;
        const details = (error.details ?? {}) as { violations?: CloseViolation[] };
        await emitCloseBlocked(
          institute.instituteId,
          period,
          details.violations ?? [],
          requestId,
        );
        log.warn(
          { instituteId: institute.instituteId, periodKey, details: error.details },
          "monthly close blocked by reconciliation",
        );
      } else {
        stats.institutesFailed += 1;
        log.error(
          { err: error, instituteId: institute.instituteId, periodKey },
          "monthly close failed",
        );
      }
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error:
          error instanceof AppError
            ? `${error.code}: ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error),
      });
    }
  }

  return stats;
}
