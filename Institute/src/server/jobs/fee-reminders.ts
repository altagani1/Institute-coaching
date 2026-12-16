import "server-only";

import { addDaysCivil, type CivilDate } from "@/lib/dates";
import {
  withPlatformTransaction,
  withTenantTransaction,
  type PlatformContext,
} from "@/server/db/rls";
import { feeRemindersGateOpen, localClock } from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
} from "@/server/jobs/job-runs";
import { childLogger } from "@/server/logger";
import { civilToDbDate, jobTenantContext } from "@/server/services/fees/billing-shared";
import { emitEvent } from "@/server/services/notifications/outbox";

// Emit-time payload validation: registering the handlers here means a
// malformed reminder payload aborts THIS transaction instead of dead-
// lettering at fan-out (outbox.ts contract).
import "@/server/services/notifications/handlers";

/**
 * `fee-reminders` (09 §5.2; 08 §1.9): hourly Vercel Cron tick, gated to each
 * institute's LOCAL hour 9. One `job_runs` claim per local date. The whole
 * ladder runs in one job: stages default `[-3, 0, +3, +7, +14]` days
 * relative to `due_date` (override: `institute_settings.fee_reminder_stages`);
 * a stage fires when `due_date + stage = today`, i.e. it selects open
 * invoices with `due_date = today - stage`.
 *
 * Fees produces EVENTS only (`fees.reminder.triggered`, dedupe
 * `fees.reminder.<stage>:<invoiceId>` — re-runs emit nothing new); guardian
 * resolution, phone grouping, templates, quotas and channels are all owned
 * by the notifications engine from the event onward. The settle-check runs
 * twice: here (only open invoices selected) and again at fan-out (an invoice
 * paid in between is skipped, reason 'expired').
 */

export const FEE_REMINDERS_JOB_KEY = "fee-reminders";

const DEFAULT_STAGES = [-3, 0, 3, 7, 14];

interface ReminderInstitute {
  instituteId: string;
  timezone: string;
  stages: number[];
}

async function listReminderInstitutes(
  ctx: PlatformContext,
): Promise<ReminderInstitute[]> {
  return withPlatformTransaction(ctx, async (tx) => {
    const rows = await tx.institute.findMany({
      where: { status: "active" },
      select: {
        id: true,
        settings: { select: { timezone: true, feeReminderStages: true } },
      },
    });
    return rows.map((row) => ({
      instituteId: row.id,
      timezone: row.settings?.timezone ?? "Asia/Karachi",
      stages:
        row.settings !== null && row.settings.feeReminderStages.length > 0
          ? [...row.settings.feeReminderStages].sort((a, b) => a - b)
          : [...DEFAULT_STAGES],
    }));
  });
}

export interface ReminderInstituteResult {
  eventsEmitted: number;
  invoicesSelected: number;
}

/** One institute's ladder for one local date (exported for tests). */
export async function runFeeRemindersForInstitute(
  instituteId: string,
  today: CivilDate,
  stages: readonly number[],
  requestId: string,
): Promise<ReminderInstituteResult> {
  const ctx = jobTenantContext(instituteId, requestId);
  const finalStage = stages[stages.length - 1];
  const result: ReminderInstituteResult = {
    eventsEmitted: 0,
    invoicesSelected: 0,
  };

  for (const stage of stages) {
    // stage = days after due_date at which this rung fires.
    const dueDate = addDaysCivil(today, -stage);
    await withTenantTransaction(ctx, async (tx) => {
      const invoices = await tx.feeInvoice.findMany({
        where: {
          dueDate: civilToDbDate(dueDate),
          status: { in: ["issued", "partially_paid"] },
        },
        select: {
          id: true,
          studentId: true,
          netPaisa: true,
          paidPaisa: true,
        },
        orderBy: { invoiceNo: "asc" },
      });
      const open = invoices.filter(
        (invoice) => invoice.netPaisa > invoice.paidPaisa,
      );
      result.invoicesSelected += open.length;
      for (const invoice of open) {
        await emitEvent(tx, instituteId, {
          eventType: "fees.reminder.triggered",
          entityType: "fee_invoice",
          entityId: invoice.id,
          payload: {
            stage,
            invoiceId: invoice.id,
            studentId: invoice.studentId,
            amountDuePaisa: (invoice.netPaisa - invoice.paidPaisa).toString(),
            dueDate,
            isFinalStage: stage === finalStage,
          },
          dedupeKey: `fees.reminder.${stage}:${invoice.id}`,
        });
        result.eventsEmitted += 1;
      }
    });
  }
  return result;
}

export interface FeeRemindersJobStats {
  institutesGated: number;
  institutesProcessed: number;
  institutesSkipped: number;
  institutesFailed: number;
  eventsEmitted: number;
}

export interface FeeRemindersJobOptions {
  now?: Date;
  /** Bypass the local-hour gate (manual re-runs, tests). */
  force?: boolean;
  requestId?: string;
}

export async function runFeeReminders(
  options: FeeRemindersJobOptions = {},
): Promise<FeeRemindersJobStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({ requestId, surface: FEE_REMINDERS_JOB_KEY });

  const institutes = await listReminderInstitutes(platformCtx);
  const gated = institutes
    .map((institute) => ({
      institute,
      clock: localClock(now, institute.timezone),
    }))
    .filter(({ clock }) => options.force === true || feeRemindersGateOpen(clock));

  const stats: FeeRemindersJobStats = {
    institutesGated: gated.length,
    institutesProcessed: 0,
    institutesSkipped: 0,
    institutesFailed: 0,
    eventsEmitted: 0,
  };

  for (const { institute, clock } of gated) {
    const periodKey = clock.date; // one ladder run per institute-local day
    const { runId } = await claimJobRun(
      platformCtx,
      FEE_REMINDERS_JOB_KEY,
      institute.instituteId,
      periodKey,
    );
    if (runId === null) {
      stats.institutesSkipped += 1;
      continue;
    }
    try {
      const result = await runFeeRemindersForInstitute(
        institute.instituteId,
        clock.date,
        institute.stages,
        requestId,
      );
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: { ...result },
      });
      stats.institutesProcessed += 1;
      stats.eventsEmitted += result.eventsEmitted;
    } catch (error) {
      stats.institutesFailed += 1;
      log.error(
        { err: error, instituteId: institute.instituteId, periodKey },
        "fee reminder ladder failed",
      );
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return stats;
}
