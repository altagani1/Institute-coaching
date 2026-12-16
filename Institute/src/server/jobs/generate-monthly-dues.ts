import "server-only";

import { revalidateTag } from "next/cache";

import { PRORATION_MODES, type ProrationMode } from "@/features/fees/schemas/billing";
import { cacheTagFor } from "@/lib/cache-tags";
import { withPlatformTransaction, type PlatformContext } from "@/server/db/rls";
import {
  duesGateOpen,
  localClock,
  monthKeyToPeriod,
} from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
} from "@/server/jobs/job-runs";
import { generateMonthlyDuesForInstitute } from "@/server/services/fees/billing";
import { childLogger } from "@/server/logger";

/**
 * `generate-monthly-dues` (09 §5.2 cron catalog; 08 §1.4): hourly Vercel
 * Cron tick, gated to each institute's LOCAL hour 0 (the 00:30 tick) on its
 * `billing_day`. Per gated institute, one `job_runs` claim per `'YYYY-MM'`
 * period, then the billing core generates every ACTIVE enrollment's monthly
 * invoice (structure resolution -> proration -> discounts -> advance-credit
 * auto-allocation -> gapless invoice numbers), chunked 500 per transaction.
 *
 * Idempotency is layered: `uq_fee_invoices_student_period` is the domain
 * constraint (run twice -> one invoice set), `job_runs('YYYY-MM')` makes
 * re-ticks free, and a FAILED month is re-claimed by the next gated tick on
 * any later day of the month (gate: `day >= billing_day`, hour 0).
 */

export const GENERATE_MONTHLY_DUES_JOB_KEY = "generate-monthly-dues";

export interface BillingInstitute {
  instituteId: string;
  timezone: string;
  billingDay: number;
  feeDueDay: number;
  proration: ProrationMode;
  createdAt: Date;
}

/** Active institutes + the billing settings the fee jobs gate on. */
export async function listBillingInstitutes(
  ctx: PlatformContext,
): Promise<BillingInstitute[]> {
  return withPlatformTransaction(ctx, async (tx) => {
    const rows = await tx.institute.findMany({
      where: { status: "active" },
      select: {
        id: true,
        createdAt: true,
        settings: {
          select: {
            timezone: true,
            billingDay: true,
            feeDueDay: true,
            proration: true,
          },
        },
      },
    });
    return rows.map((row) => ({
      instituteId: row.id,
      createdAt: row.createdAt,
      timezone: row.settings?.timezone ?? "Asia/Karachi",
      billingDay: row.settings?.billingDay ?? 1,
      feeDueDay: row.settings?.feeDueDay ?? 10,
      proration: PRORATION_MODES.includes(
        (row.settings?.proration ?? "none") as ProrationMode,
      )
        ? ((row.settings?.proration ?? "none") as ProrationMode)
        : "none",
    }));
  });
}

export interface DuesJobStats {
  institutesGated: number;
  institutesProcessed: number;
  institutesSkipped: number;
  institutesFailed: number;
  invoicesCreated: number;
}

export interface DuesJobOptions {
  /** Clock seam for tests. */
  now?: Date;
  /** Bypass the hour/billing-day gate (manual re-runs, tests). */
  force?: boolean;
  requestId?: string;
}

export async function runGenerateMonthlyDues(
  options: DuesJobOptions = {},
): Promise<DuesJobStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({ requestId, surface: GENERATE_MONTHLY_DUES_JOB_KEY });

  const institutes = await listBillingInstitutes(platformCtx);
  const gated = institutes
    .map((institute) => ({
      institute,
      clock: localClock(now, institute.timezone),
    }))
    .filter(
      ({ institute, clock }) =>
        options.force === true || duesGateOpen(clock, institute.billingDay),
    );

  const stats: DuesJobStats = {
    institutesGated: gated.length,
    institutesProcessed: 0,
    institutesSkipped: 0,
    institutesFailed: 0,
    invoicesCreated: 0,
  };

  for (const { institute, clock } of gated) {
    const periodKey = clock.monthKey;
    const { runId } = await claimJobRun(
      platformCtx,
      GENERATE_MONTHLY_DUES_JOB_KEY,
      institute.instituteId,
      periodKey,
    );
    if (runId === null) {
      stats.institutesSkipped += 1;
      continue;
    }

    try {
      const result = await generateMonthlyDuesForInstitute(
        institute.instituteId,
        monthKeyToPeriod(periodKey),
        { feeDueDay: institute.feeDueDay, proration: institute.proration },
        requestId,
      );
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: { ...result },
      });
      stats.institutesProcessed += 1;
      stats.invoicesCreated += result.invoicesCreated;
      if (result.invoicesCreated > 0) {
        // Route-handler surface → revalidateTag(tag, 'max') (Next 16 brief §4).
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
        "monthly dues generation failed",
      );
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return stats;
}
