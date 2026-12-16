import { createHash } from "node:crypto";

import { Client as QstashClient } from "@upstash/qstash";

import { env } from "@/lib/env";
import { newId } from "@/lib/ids";
import { countSmsSegments } from "@/lib/sms-segments";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import { childLogger } from "@/server/logger";
import {
  engineTenantContext,
  SYSTEM_ACTOR_ID,
} from "@/server/services/notifications/context";
import {
  resolveSmsDriver,
  type SmsDriver,
  type OutboundSms,
  type SmsSendResult,
} from "@/server/services/notifications/channels/sms/driver";
import {
  classifyFailure,
  nextSmsAttempt,
} from "@/server/services/notifications/retry";

// ─── Driver contributions (one side-effect import per adapter) ──────────────
// The ONLY driver today is `log` (provider procurement pending, 09 OQ #1). A
// real adapter adds its file + one import line here + its key to SMS_DRIVER.
import "@/server/services/notifications/channels/sms/log-driver";

// Wire-schema re-export for the QStash Route Handler (ADR-1: app imports
// the server core, which owns the "one schema, two parses" contract).
export { DeliverSmsJobBodySchema } from "@/features/notifications/schemas";

/**
 * The `deliver-sms` path (09 §5.2 catalog row 2) — ONE code path behind two
 * entrances:
 *
 * - **QStash worker** `POST /api/v1/jobs/deliver-sms` (Upstash-Signature)
 *   when QStash is configured: per-batch retries + DLQ ride QStash.
 * - **Inline direct dispatch** from the dispatcher when QStash env is unset
 *   (dev): {@link dispatchSmsBatch} falls through to {@link deliverSmsBatch}
 *   in-process. The seam per 09 §5.1 is preserved — configuring QSTASH_TOKEN
 *   flips the transport without code changes.
 *
 * Cost governance re-checks at delivery (09 §8): quiet hours re-schedule (to
 * the window edge, never skipped), monthly quota and balance produce
 * first-class `skipped` rows, and `sms_usage_counters` is updated in the
 * SAME transaction as the delivery rows.
 */

/* -------------------------------------------------------------------------- *
 * Institute SMS policy (code defaults when the settings row is absent)
 * -------------------------------------------------------------------------- */

export interface SmsPolicy {
  senderId: string | null;
  defaultLocale: string;
  monthlyQuotaSegments: number;
  ratePaisaPerSegment: bigint;
  balancePaisa: bigint;
  quietHoursStart: number;
  quietHoursEnd: number;
  timezone: string;
}

export async function loadSmsPolicy(
  tx: TenantTransaction,
): Promise<SmsPolicy> {
  const [sms, settings] = await Promise.all([
    tx.instituteSmsSettings.findFirst({
      select: {
        senderId: true,
        defaultLocale: true,
        monthlyQuotaSegments: true,
        ratePaisaPerSegment: true,
        balancePaisa: true,
        quietHoursStart: true,
        quietHoursEnd: true,
      },
    }),
    tx.instituteSettings.findFirst({ select: { timezone: true } }),
  ]);
  return {
    senderId: sms?.senderId ?? null,
    defaultLocale: sms?.defaultLocale ?? "en",
    monthlyQuotaSegments: sms?.monthlyQuotaSegments ?? 3000,
    ratePaisaPerSegment: sms?.ratePaisaPerSegment ?? 0n,
    balancePaisa: sms?.balancePaisa ?? 0n,
    quietHoursStart: sms?.quietHoursStart ?? 21,
    quietHoursEnd: sms?.quietHoursEnd ?? 8,
    timezone: settings?.timezone ?? "Asia/Karachi",
  };
}

/* -------------------------------------------------------------------------- *
 * Quiet hours (ADR-8: institute-local wall clock)
 * -------------------------------------------------------------------------- */

interface LocalWallClock {
  civil: string; // 'YYYY-MM-DD'
  hour: number;
}

function localWallClock(now: Date, timeZone: string): LocalWallClock {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return {
    civil: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")) % 24,
  };
}

/** UTC instant of local `hour:00` on civil date `civil` in `timeZone`. */
function zonedHourUtc(civil: string, hour: number, timeZone: string): Date {
  const guess = new Date(
    `${civil}T${String(hour).padStart(2, "0")}:00:00.000Z`,
  );
  const wall = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(guess);
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(wall.find((part) => part.type === type)?.value ?? "0");
  const wallAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
  );
  return new Date(guess.getTime() - (wallAsUtc - guess.getTime()));
}

/** In the no-SMS window? (start > end wraps midnight, e.g. 21 → 8.) */
export function inQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false; // degenerate config = no window
  return start < end
    ? hour >= start && hour < end
    : hour >= start || hour < end;
}

/** Next UTC instant the quiet window ENDS (today or tomorrow, local). */
export function quietHoursResumeAt(
  now: Date,
  timeZone: string,
  start: number,
  end: number,
): Date {
  const clock = localWallClock(now, timeZone);
  // Wrapped window (21→8): evening hours resume TOMORROW at `end`; small
  // hours resume TODAY at `end`. Non-wrapped: always today at `end`.
  const resumeTomorrow = start > end && clock.hour >= start;
  const base = zonedHourUtc(clock.civil, end, timeZone);
  return resumeTomorrow ? new Date(base.getTime() + 24 * 60 * 60_000) : base;
}

/* -------------------------------------------------------------------------- *
 * Delivery
 * -------------------------------------------------------------------------- */

export interface SmsDeliveryStats {
  claimed: number;
  sent: number;
  failed: number;
  requeued: number;
  skipped: number;
  rescheduled: number;
  segments: number;
}

export interface DeliverSmsOptions {
  now?: Date;
  requestId?: string;
  /** Test seam; defaults to the env-selected driver (`SMS_DRIVER`). */
  driver?: SmsDriver;
}

interface ClaimedSmsRow {
  id: string;
  phoneE164: string | null;
  body: string;
  dedupeKey: string;
  attempts: number;
  smsSegments: number | null;
}

/**
 * Deliver one batch of queued SMS notifications for one institute — the
 * WORKER body shared verbatim by the QStash route and the inline fallback.
 * Idempotent: a duplicate invocation finds nothing `queued` (status CAS) and
 * `uq_notification_deliveries_notification_id_attempt_no` blocks phantom
 * attempt rows.
 */
export async function deliverSmsBatch(
  instituteId: string,
  notificationIds: readonly string[],
  options: DeliverSmsOptions = {},
): Promise<SmsDeliveryStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "deliver-sms";
  const driver = options.driver ?? resolveSmsDriver(env.SMS_DRIVER);
  const ctx = engineTenantContext(instituteId, requestId);
  const stats: SmsDeliveryStats = {
    claimed: 0,
    sent: 0,
    failed: 0,
    requeued: 0,
    skipped: 0,
    rescheduled: 0,
    segments: 0,
  };
  if (notificationIds.length === 0) return stats;

  // Phase 1 — claim + gates, one tenant transaction.
  const outcome = await withTenantTransaction(ctx, async (tx) => {
    const policy = await loadSmsPolicy(tx);

    // Quiet hours: re-schedule, never skip (09 §4.3) — before claiming, so
    // attempts are not consumed by the clock.
    const clock = localWallClock(now, policy.timezone);
    if (inQuietHours(clock.hour, policy.quietHoursStart, policy.quietHoursEnd)) {
      const resumeAt = quietHoursResumeAt(
        now,
        policy.timezone,
        policy.quietHoursStart,
        policy.quietHoursEnd,
      );
      const rescheduled = await tx.notification.updateMany({
        where: {
          id: { in: [...notificationIds] },
          channel: "sms",
          status: "queued",
        },
        data: { scheduledFor: resumeAt, updatedBy: SYSTEM_ACTOR_ID },
      });
      return { kind: "quiet" as const, rescheduled: rescheduled.count };
    }

    const claimed = await tx.$queryRaw<ClaimedSmsRow[]>`
      UPDATE notifications
         SET status = 'sending', attempts = attempts + 1, updated_at = now()
       WHERE id = ANY(${[...notificationIds]}::uuid[])
         AND channel = 'sms'
         AND status = 'queued'
         AND (scheduled_for IS NULL OR scheduled_for <= ${now})
       RETURNING id,
                 phone_e164   AS "phoneE164",
                 body,
                 dedupe_key   AS "dedupeKey",
                 attempts,
                 sms_segments AS "smsSegments"`;

    const monthKey = clock.civil.slice(0, 7);
    const usage = await tx.smsUsageCounter.findUnique({
      where: { instituteId_month: { instituteId, month: monthKey } },
      select: { segmentsSent: true },
    });
    let segmentsUsed = usage?.segmentsSent ?? 0;
    let balanceLeft = policy.balancePaisa;

    const sendable: OutboundSms[] = [];
    const skippedIds: { id: string; reason: string }[] = [];
    const invalidIds: string[] = [];
    for (const row of claimed) {
      const info = countSmsSegments(row.body);
      const segments = row.smsSegments ?? info.segments;
      if (row.phoneE164 === null || row.phoneE164 === "") {
        invalidIds.push(row.id);
        continue;
      }
      if (segmentsUsed + segments > policy.monthlyQuotaSegments) {
        skippedIds.push({ id: row.id, reason: "quota" });
        continue;
      }
      const cost = BigInt(segments) * policy.ratePaisaPerSegment;
      if (policy.ratePaisaPerSegment > 0n && cost > balanceLeft) {
        skippedIds.push({ id: row.id, reason: "balance" });
        continue;
      }
      segmentsUsed += segments;
      balanceLeft -= cost;
      sendable.push({
        deliveryId: newId(),
        notificationId: row.id,
        to: row.phoneE164,
        body: row.body,
        ...(policy.senderId === null ? {} : { senderId: policy.senderId }),
        encoding: info.encoding,
        segments,
      });
    }

    for (const skip of skippedIds) {
      await tx.notification.update({
        where: { id: skip.id },
        data: {
          status: "skipped",
          skippedReason: skip.reason,
          updatedBy: SYSTEM_ACTOR_ID,
        },
      });
    }
    // No phone on the snapshot = terminal `NTF_INVALID_RECIPIENT` (09 §6).
    for (const id of invalidIds) {
      await tx.notification.update({
        where: { id },
        data: {
          status: "failed",
          failedAt: now,
          lastErrorCode: "NTF_INVALID_RECIPIENT",
          updatedBy: SYSTEM_ACTOR_ID,
        },
      });
    }

    const attemptsById = new Map(claimed.map((row) => [row.id, row.attempts]));
    return {
      kind: "claimed" as const,
      sendable,
      skipped: skippedIds.length,
      failedInvalid: invalidIds.length,
      claimed: claimed.length,
      attemptsById,
      monthKey,
      ratePaisaPerSegment: policy.ratePaisaPerSegment,
    };
  });

  if (outcome.kind === "quiet") {
    stats.rescheduled = outcome.rescheduled;
    return stats;
  }
  stats.claimed = outcome.claimed;
  stats.skipped = outcome.skipped;
  stats.failed += outcome.failedInvalid;
  if (outcome.sendable.length === 0) return stats;

  // Phase 2 — provider I/O OUTSIDE any transaction (09 §3).
  let results: SmsSendResult[];
  try {
    results = await driver.send(outcome.sendable);
  } catch (error) {
    childLogger({ requestId, surface: "deliver-sms" }).error(
      { err: error, instituteId, count: outcome.sendable.length },
      "sms driver batch failed",
    );
    const kind = classifyFailure(error);
    results = outcome.sendable.map((sms) => ({
      deliveryId: sms.deliveryId,
      accepted: false,
      errorCode: "NTF_PROVIDER_UNAVAILABLE",
      errorMessage: error instanceof Error ? error.message : String(error),
      retryable: kind === "retryable",
    }));
  }
  const resultByDeliveryId = new Map(results.map((r) => [r.deliveryId, r]));

  // Phase 3 — delivery rows + status transitions + usage accounting, one
  // tenant transaction (quota accounting survives exactly as far as sends).
  await withTenantTransaction(ctx, async (tx) => {
    let segmentsAccepted = 0;
    let costAccepted = 0n;

    for (const sms of outcome.sendable) {
      const result = resultByDeliveryId.get(sms.deliveryId);
      const attemptNo = outcome.attemptsById.get(sms.notificationId) ?? 1;
      const cost = BigInt(sms.segments) * outcome.ratePaisaPerSegment;
      const accepted = result?.accepted === true;

      await tx.notificationDelivery.create({
        data: {
          id: sms.deliveryId,
          instituteId,
          notificationId: sms.notificationId,
          attemptNo,
          provider: driver.key,
          providerMessageId: result?.providerMessageId ?? null,
          status: accepted ? "sent" : "failed",
          errorCode: result?.errorCode ?? null,
          errorMessage: result?.errorMessage ?? null,
          segments: sms.segments,
          costPaisa: cost,
          requestedAt: now,
          completedAt: new Date(),
          createdBy: SYSTEM_ACTOR_ID,
        },
      });

      if (accepted) {
        segmentsAccepted += sms.segments;
        costAccepted += cost;
        await tx.notification.update({
          where: { id: sms.notificationId },
          data: {
            status: "sent",
            sentAt: now,
            smsSegments: sms.segments,
            costPaisa: cost,
            lastErrorCode: null,
            updatedBy: SYSTEM_ACTOR_ID,
          },
        });
        stats.sent += 1;
        stats.segments += sms.segments;
        continue;
      }

      const decision = nextSmsAttempt(
        attemptNo,
        result?.retryable === false ? "terminal" : "retryable",
        now,
      );
      await tx.notification.update({
        where: { id: sms.notificationId },
        data:
          decision.outcome === "retry"
            ? {
                status: "queued",
                scheduledFor: decision.retryAt,
                lastErrorCode: result?.errorCode ?? "NTF_PROVIDER_UNAVAILABLE",
                updatedBy: SYSTEM_ACTOR_ID,
              }
            : {
                status: "failed",
                failedAt: now,
                lastErrorCode: result?.errorCode ?? "NTF_PROVIDER_UNAVAILABLE",
                updatedBy: SYSTEM_ACTOR_ID,
              },
      });
      if (decision.outcome === "retry") stats.requeued += 1;
      else stats.failed += 1;
    }

    if (segmentsAccepted > 0) {
      await tx.smsUsageCounter.upsert({
        where: {
          instituteId_month: { instituteId, month: outcome.monthKey },
        },
        create: {
          instituteId,
          month: outcome.monthKey,
          segmentsSent: segmentsAccepted,
          costPaisa: costAccepted,
        },
        update: {
          segmentsSent: { increment: segmentsAccepted },
          costPaisa: { increment: costAccepted },
        },
      });
      if (outcome.ratePaisaPerSegment > 0n) {
        await tx.instituteSmsSettings.updateMany({
          where: { instituteId },
          data: { balancePaisa: { decrement: costAccepted } },
        });
      }
    }
  });

  return stats;
}

/* -------------------------------------------------------------------------- *
 * Transport seam: QStash when configured, inline direct dispatch otherwise
 * -------------------------------------------------------------------------- */

/** QStash publishing is configured (dev leaves it unset → inline path). */
export function qstashConfigured(): boolean {
  const token = process.env.QSTASH_TOKEN;
  return typeof token === "string" && token.length > 0;
}

/**
 * Hand one institute-scoped batch to the deliver-sms path (09 §5.1): publish
 * to QStash targeting `POST /api/v1/jobs/deliver-sms` when configured
 * (independent retries + DLQ; `Upstash-Deduplication-Id` = batch hash), else
 * run the worker body inline. Returns the transport used.
 */
export async function dispatchSmsBatch(
  instituteId: string,
  notificationIds: readonly string[],
  options: DeliverSmsOptions = {},
): Promise<"enqueued" | "inline"> {
  if (qstashConfigured()) {
    const client = new QstashClient({ token: process.env.QSTASH_TOKEN ?? "" });
    const deduplicationId = createHash("sha256")
      .update([...notificationIds].sort().join(","))
      .digest("hex");
    await client.publishJSON({
      url: `${process.env.NEXT_PUBLIC_APP_URL ?? ""}/api/v1/jobs/deliver-sms`,
      body: { instituteId, notificationIds: [...notificationIds] },
      deduplicationId,
    });
    return "enqueued";
  }
  await deliverSmsBatch(instituteId, notificationIds, options);
  return "inline";
}
