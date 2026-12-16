import "server-only";

import { revalidateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import {
  withTenantTransaction,
  type TenantTransaction,
} from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  jobPlatformContext,
  listActiveInstitutes,
  JOB_ACTOR_ID,
} from "@/server/jobs/job-runs";
import { childLogger } from "@/server/logger";
import { serverHlc } from "@/server/services/academic/hlc";
import { emitPublishedEvent } from "@/server/services/announcements/service";
import { drainOutbox } from "@/server/services/notifications/dispatcher";
import {
  allocateRowVersions,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * `dispatch-announcements` (09 §5.2, every 5 minutes — the accepted publish
 * SLA; 08 §3.3): flat tick, no local-hour gate and no `job_runs` period
 * (idempotency IS the claim — a conditional `UPDATE … WHERE status =
 * 'scheduled'` per row, so overlapping ticks and a concurrent publish-now
 * Server Action can never double-publish; the event `dedupe_key` is the
 * second, independent guard).
 *
 * Per institute (tenant transaction — RLS applies):
 *  1. claim due rows scheduled → published, re-stamp their target rows
 *     (they enter the pull predicate now — buckets.ts), emit ONE
 *     `announcements.announcement.published` event per claim IN THE SAME
 *     transaction;
 *  2. flip published rows past `expires_at` → expired (cosmetic +
 *     pull-mirror hygiene; read paths filter by `expires_at` themselves).
 *
 * Fan-out (guardian SMS via the LOG driver, teacher in-app/push) is the
 * notification engine's job; we kick an inline drain per publishing
 * institute so SMS leaves within the tick, with the minutely
 * `dispatch-outbox` cron as the correctness backstop.
 */

export const DISPATCH_ANNOUNCEMENTS_JOB_KEY = "dispatch-announcements";

function jobTenantContext(instituteId: string, requestId: string): TenantContext {
  return { instituteId, userId: JOB_ACTOR_ID, role: "admin", requestId };
}

export interface DispatchAnnouncementsStats {
  published: number;
  expired: number;
  institutesTouched: number;
  institutesFailed: number;
}

export interface DispatchAnnouncementsOptions {
  now?: Date;
  requestId?: string;
  /** Skip the inline drain (tests that assert queued state). */
  skipDrain?: boolean;
}

interface DueRow {
  id: string;
  title: string;
  body: string;
  sendSms: boolean;
}

async function restampTargets(
  tx: TenantTransaction,
  instituteId: string,
  announcementId: string,
): Promise<void> {
  const targets = await tx.announcementTarget.findMany({
    where: { announcementId },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  if (targets.length === 0) return;
  const rowVersions = await allocateRowVersions(tx, instituteId, targets.length);
  for (const [index, target] of targets.entries()) {
    await tx.announcementTarget.updateMany({
      where: { id: target.id },
      data: syncUpdateStamp({
        rowVersion: rowVersions[index] ?? rowVersions[rowVersions.length - 1]!,
        hlc: serverHlc(),
        actor: JOB_ACTOR_ID,
      }),
    });
  }
}

/** One institute's publish + expire sweep (exported for tests). */
export async function dispatchAnnouncementsForInstitute(
  instituteId: string,
  now: Date,
  requestId: string,
): Promise<{ published: number; expired: number }> {
  const ctx = jobTenantContext(instituteId, requestId);
  return withTenantTransaction(ctx, async (tx) => {
    // ── Publish due schedules ────────────────────────────────────────────
    const due = await tx.announcement.findMany({
      where: {
        status: "scheduled",
        publishAt: { lte: now },
        deletedAt: null,
      },
      select: { id: true, title: true, body: true, sendSms: true },
      orderBy: { publishAt: "asc" },
      take: 100,
    });

    let published = 0;
    for (const row of due as DueRow[]) {
      const rowVersions = await allocateRowVersions(tx, instituteId, 1);
      // The 09 §5.2 claim: conditional UPDATE — count 0 means another
      // runner (or a publish-now action) got there first.
      const claimed = await tx.announcement.updateMany({
        where: { id: row.id, status: "scheduled" },
        data: {
          status: "published",
          ...syncUpdateStamp({
            rowVersion: rowVersions[0]!,
            hlc: serverHlc(),
            actor: JOB_ACTOR_ID,
          }),
        },
      });
      if (claimed.count === 0) continue;
      await restampTargets(tx, instituteId, row.id);
      await emitPublishedEvent(tx, instituteId, row);
      published += 1;
    }

    // ── Expire past-expiry published rows ────────────────────────────────
    const toExpire = await tx.announcement.findMany({
      where: {
        status: "published",
        expiresAt: { lte: now },
        deletedAt: null,
      },
      select: { id: true },
      take: 100,
    });
    let expired = 0;
    for (const row of toExpire) {
      const rowVersions = await allocateRowVersions(tx, instituteId, 1);
      const flipped = await tx.announcement.updateMany({
        where: { id: row.id, status: "published" },
        data: {
          status: "expired",
          ...syncUpdateStamp({
            rowVersion: rowVersions[0]!,
            hlc: serverHlc(),
            actor: JOB_ACTOR_ID,
          }),
        },
      });
      expired += flipped.count;
    }

    return { published, expired };
  });
}

export async function runDispatchAnnouncements(
  options: DispatchAnnouncementsOptions = {},
): Promise<DispatchAnnouncementsStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "cron";
  const platformCtx = jobPlatformContext(requestId);
  const log = childLogger({ requestId, surface: DISPATCH_ANNOUNCEMENTS_JOB_KEY });

  const stats: DispatchAnnouncementsStats = {
    published: 0,
    expired: 0,
    institutesTouched: 0,
    institutesFailed: 0,
  };

  const institutes = await listActiveInstitutes(platformCtx);
  for (const institute of institutes) {
    try {
      const result = await dispatchAnnouncementsForInstitute(
        institute.instituteId,
        now,
        requestId,
      );
      if (result.published === 0 && result.expired === 0) continue;
      stats.published += result.published;
      stats.expired += result.expired;
      stats.institutesTouched += 1;

      // Job surface → revalidateTag(tag, 'max') (Next 16 brief §4): the
      // dashboard's "recent announcements" widget caches on this tag.
      revalidateTag(cacheTagFor("announcements", institute.instituteId), "max");

      if (result.published > 0 && options.skipDrain !== true) {
        // Fast path: fan the fresh events out now (SKIP LOCKED + dedupe
        // keys make overlap with the minutely dispatcher harmless).
        await drainOutbox({
          instituteId: institute.instituteId,
          requestId,
          now,
        });
      }
    } catch (error) {
      stats.institutesFailed += 1;
      log.error(
        { err: error, instituteId: institute.instituteId },
        "announcement dispatch failed for institute",
      );
    }
  }
  return stats;
}
