import "server-only";

import type { CivilDate } from "@/lib/dates";
import { withTenantTransaction } from "@/server/db/rls";
import { birthdayDigestGateOpen, localClock } from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
  listActiveInstitutes,
} from "@/server/jobs/job-runs";
import { childLogger } from "@/server/logger";
import { engineTenantContext } from "@/server/services/notifications/context";
import { emitEvent } from "@/server/services/notifications/outbox";

// Emit-time payload validation (same rationale as fee-reminders.ts).
import "@/server/services/notifications/handlers";

/**
 * `birthday-digest` (09 §5.2; 07 §6.3): hourly Vercel Cron tick gated to
 * each institute's LOCAL hour 7. STUDENTS ONLY (teachers have no DOB
 * column). Compiles the day's birthdays into ONE
 * `students.birthday_digest.compiled` event (dedupe
 * `birthdays:<institute>:<local date>`) → in-app digest to admin +
 * receptionist via the notifications engine. Zero birthdays = zero events
 * (no noise). Feb-29 birthdays celebrate on Feb-28 in non-leap years.
 */

export const BIRTHDAY_DIGEST_JOB_KEY = "birthday-digest";

interface BirthdayStudent {
  id: string;
  fullName: string;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** (month, day) pairs celebrated on `today` (Feb-29 → Feb-28 rule). */
export function birthdayMonthDays(
  today: CivilDate,
): Array<{ month: number; day: number }> {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const day = Number(today.slice(8, 10));
  const pairs = [{ month, day }];
  if (month === 2 && day === 28 && !isLeapYear(year)) {
    pairs.push({ month: 2, day: 29 });
  }
  return pairs;
}

export interface BirthdayInstituteResult {
  birthdays: number;
  emitted: boolean;
}

/** One institute's digest for one local date (exported for tests). */
export async function runBirthdayDigestForInstitute(
  instituteId: string,
  today: CivilDate,
  requestId: string,
): Promise<BirthdayInstituteResult> {
  const ctx = engineTenantContext(instituteId, requestId);
  return withTenantTransaction(ctx, async (tx) => {
    const pairs = birthdayMonthDays(today);
    const students: BirthdayStudent[] = [];
    for (const pair of pairs) {
      // Expression match rides idx_students_institute_id_dob_month (02 §4.1).
      const rows = await tx.$queryRaw<{ id: string; full_name: string }[]>`
        SELECT id, full_name
          FROM students
         WHERE status = 'active'
           AND deleted_at IS NULL
           AND date_of_birth IS NOT NULL
           AND EXTRACT(MONTH FROM date_of_birth) = ${pair.month}
           AND EXTRACT(DAY FROM date_of_birth) = ${pair.day}
         ORDER BY full_name`;
      students.push(...rows.map((row) => ({ id: row.id, fullName: row.full_name })));
    }
    if (students.length === 0) return { birthdays: 0, emitted: false };

    await emitEvent(tx, instituteId, {
      eventType: "students.birthday_digest.compiled",
      entityType: "institute",
      entityId: instituteId,
      payload: {
        date: today,
        students: students.map((s) => ({
          studentId: s.id,
          fullName: s.fullName,
        })),
      },
      dedupeKey: `birthdays:${instituteId}:${today}`,
    });
    return { birthdays: students.length, emitted: true };
  });
}

export interface BirthdayDigestJobStats {
  institutesGated: number;
  institutesProcessed: number;
  institutesSkipped: number;
  institutesFailed: number;
  digestsEmitted: number;
}

export interface BirthdayDigestJobOptions {
  now?: Date;
  /** Bypass the local-hour gate (manual re-runs, tests). */
  force?: boolean;
  requestId?: string;
}

export async function runBirthdayDigest(
  options: BirthdayDigestJobOptions = {},
): Promise<BirthdayDigestJobStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({ requestId, surface: BIRTHDAY_DIGEST_JOB_KEY });

  const institutes = await listActiveInstitutes(platformCtx);
  const gated = institutes
    .map((institute) => ({
      institute,
      clock: localClock(now, institute.timezone),
    }))
    .filter(
      ({ clock }) => options.force === true || birthdayDigestGateOpen(clock),
    );

  const stats: BirthdayDigestJobStats = {
    institutesGated: gated.length,
    institutesProcessed: 0,
    institutesSkipped: 0,
    institutesFailed: 0,
    digestsEmitted: 0,
  };

  for (const { institute, clock } of gated) {
    const periodKey = clock.date;
    const { runId } = await claimJobRun(
      platformCtx,
      BIRTHDAY_DIGEST_JOB_KEY,
      institute.instituteId,
      periodKey,
    );
    if (runId === null) {
      stats.institutesSkipped += 1;
      continue;
    }
    try {
      const result = await runBirthdayDigestForInstitute(
        institute.instituteId,
        clock.date,
        requestId,
      );
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: { ...result },
      });
      stats.institutesProcessed += 1;
      if (result.emitted) stats.digestsEmitted += 1;
    } catch (error) {
      stats.institutesFailed += 1;
      log.error(
        { err: error, instituteId: institute.instituteId, periodKey },
        "birthday digest failed",
      );
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return stats;
}
