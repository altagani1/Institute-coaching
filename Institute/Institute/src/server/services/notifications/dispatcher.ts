import { Prisma } from "@prisma/client";

import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { countSmsSegments } from "@/lib/sms-segments";
import {
  withPlatformTransaction,
  withTenantTransaction,
  type PlatformContext,
  type TenantTransaction,
} from "@/server/db/rls";
import { childLogger } from "@/server/logger";
import {
  deliverPushBatch,
  type DeliverPushOptions,
  type PushDeliveryStats,
} from "@/server/services/notifications/channels/push";
import {
  dispatchSmsBatch,
  type DeliverSmsOptions,
} from "@/server/services/notifications/channels/sms/deliver";
import {
  engineTenantContext,
  SYSTEM_ACTOR_ID,
} from "@/server/services/notifications/context";
import {
  isSuppressed,
  loadSuppressions,
} from "@/server/services/notifications/preferences";
import {
  resolveEventHandler,
  templateKeyFor,
  type EventContent,
  type NotificationChannelKey,
} from "@/server/services/notifications/registry";
import {
  loadTemplateOverrides,
  renderMessage,
} from "@/server/services/notifications/render";
import {
  classifyFailure,
  nextOutboxAttempt,
} from "@/server/services/notifications/retry";

// Handler contributions register through this barrel — importing the
// dispatcher guarantees registration before any fan-out.
import "@/server/services/notifications/handlers";

/**
 * The outbox dispatcher (09 §3) — stage 1 (fan-out) + stage 2 (delivery
 * hand-off) of the two-stage pipeline, both idempotent:
 *
 * 1. Claim pending events cross-tenant (`FOR UPDATE SKIP LOCKED`, batch 100,
 *    oldest first) under the platform context, then process EACH event inside
 *    its institute's tenant transaction: validate payload → settle-check →
 *    resolve recipients (current data) → render (override → default) →
 *    preference gates → insert `notifications` rows (dedupe-keyed; re-runs
 *    insert nothing) → mark the event `processed`.
 * 2. Sweep due `queued` rows per channel: `in_app` is complete at insert
 *    (the row IS the delivery); `push` sends inline; `sms` batches ride the
 *    deliver-sms path (QStash when configured, inline otherwise).
 *
 * Failures are classified (ADR-9): poison events go `dead` on the FIRST
 * attempt; transient failures back off 1m→6h and dead-letter after 8
 * (09 §6). Invoked by the minutely cron tick (the guarantee) and by `after()`
 * fast paths (best-effort) — overlap is harmless by SKIP LOCKED + dedupe.
 */

export const DISPATCH_BATCH_SIZE = 100;
/** SMS batch cap per QStash message / bulk provider call (09 §8). */
export const SMS_BATCH_SIZE = 100;
/** Queued-row sweep bound per drain (push inline + sms hand-off). */
const SWEEP_LIMIT = 500;

interface ClaimedEvent {
  id: string;
  instituteId: string;
  eventType: string;
  entityType: string;
  entityId: string;
  payload: unknown;
  dedupeKey: string;
  attempts: number;
  occurredAt: Date;
}

export interface DrainStats {
  claimed: number;
  processed: number;
  retried: number;
  dead: number;
  notificationsCreated: number;
  notificationsSkipped: number;
  push: PushDeliveryStats;
  smsBatches: { enqueued: number; inline: number };
}

export interface DrainOptions {
  now?: Date;
  requestId?: string;
  batchSize?: number;
  /** Narrow to one institute (the `after()` fast path). */
  instituteId?: string;
  /** Test/transport seams passed through to the channel deliverers. */
  smsOptions?: DeliverSmsOptions;
  pushOptions?: DeliverPushOptions;
}

export async function drainOutbox(
  options: DrainOptions = {},
): Promise<DrainStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "dispatch-outbox";
  const batchSize = options.batchSize ?? DISPATCH_BATCH_SIZE;
  const platformCtx: PlatformContext = { userId: SYSTEM_ACTOR_ID, requestId };
  const log = childLogger({ requestId, surface: "dispatch-outbox" });

  const stats: DrainStats = {
    claimed: 0,
    processed: 0,
    retried: 0,
    dead: 0,
    notificationsCreated: 0,
    notificationsSkipped: 0,
    push: {
      claimed: 0,
      sent: 0,
      failed: 0,
      requeued: 0,
      skipped: 0,
      subscriptionsExpired: 0,
    },
    smsBatches: { enqueued: 0, inline: 0 },
  };

  // ── Stage 1: claim + fan-out ─────────────────────────────────────────────
  const instituteFilter =
    options.instituteId === undefined
      ? Prisma.empty
      : Prisma.sql`AND institute_id = ${options.instituteId}::uuid`;
  const events = await withPlatformTransaction(platformCtx, (tx) =>
    tx.$queryRaw<ClaimedEvent[]>(Prisma.sql`
      UPDATE outbox_events
         SET status = 'processing', attempts = attempts + 1, updated_at = now()
       WHERE id IN (
               SELECT id FROM outbox_events
                WHERE ((status = 'pending' AND next_attempt_at <= ${now})
                       -- reaper: reclaim rows stranded 'processing' by a crash
                       OR (status = 'processing'
                           AND updated_at <= ${new Date(now.getTime() - 15 * 60_000)}))
                  ${instituteFilter}
                ORDER BY occurred_at
                LIMIT ${batchSize}
                FOR UPDATE SKIP LOCKED)
       RETURNING id,
                 institute_id AS "instituteId",
                 event_type   AS "eventType",
                 entity_type  AS "entityType",
                 entity_id    AS "entityId",
                 payload,
                 dedupe_key   AS "dedupeKey",
                 attempts,
                 occurred_at  AS "occurredAt"`),
  );
  stats.claimed = events.length;

  for (const event of events) {
    try {
      const outcome = await fanOutEvent(event, now, requestId);
      stats.processed += 1;
      stats.notificationsCreated += outcome.created;
      stats.notificationsSkipped += outcome.skipped;
    } catch (error) {
      const decision = nextOutboxAttempt(
        event.attempts,
        classifyFailure(error),
        now,
      );
      const message =
        error instanceof Error ? error.message : String(error);
      log.error(
        {
          err: error,
          eventId: event.id,
          eventType: event.eventType,
          instituteId: event.instituteId,
          attempts: event.attempts,
          outcome: decision.outcome,
        },
        "outbox event fan-out failed",
      );
      await withPlatformTransaction(platformCtx, async (tx) => {
        await tx.outboxEvent.updateMany({
          where: { id: event.id },
          data:
            decision.outcome === "dead"
              ? { status: "dead", lastError: message.slice(0, 2000) }
              : {
                  status: "pending",
                  nextAttemptAt: decision.nextAttemptAt,
                  lastError: message.slice(0, 2000),
                },
        });
      });
      if (decision.outcome === "dead") stats.dead += 1;
      else stats.retried += 1;
    }
  }

  // ── Stage 2: channel sweeps (also picks up retries + crash leftovers) ────
  const due = await withPlatformTransaction(platformCtx, (tx) =>
    tx.$queryRaw<
      { id: string; instituteId: string; channel: "push" | "sms" }[]
    >(Prisma.sql`
      SELECT id, institute_id AS "instituteId", channel
        FROM notifications
       WHERE channel IN ('push', 'sms')
         AND status = 'queued'
         AND (scheduled_for IS NULL OR scheduled_for <= ${now})
         ${instituteFilter}
       ORDER BY created_at
       LIMIT ${SWEEP_LIMIT}`),
  );

  const pushByInstitute = new Map<string, string[]>();
  const smsByInstitute = new Map<string, string[]>();
  for (const row of due) {
    const bucket = row.channel === "push" ? pushByInstitute : smsByInstitute;
    const list = bucket.get(row.instituteId) ?? [];
    list.push(row.id);
    bucket.set(row.instituteId, list);
  }

  for (const [instituteId, ids] of pushByInstitute) {
    const pushStats = await deliverPushBatch(instituteId, ids, {
      now,
      requestId,
      ...options.pushOptions,
    });
    stats.push.claimed += pushStats.claimed;
    stats.push.sent += pushStats.sent;
    stats.push.failed += pushStats.failed;
    stats.push.requeued += pushStats.requeued;
    stats.push.skipped += pushStats.skipped;
    stats.push.subscriptionsExpired += pushStats.subscriptionsExpired;
  }

  for (const [instituteId, ids] of smsByInstitute) {
    for (let i = 0; i < ids.length; i += SMS_BATCH_SIZE) {
      const chunk = ids.slice(i, i + SMS_BATCH_SIZE);
      const transport = await dispatchSmsBatch(instituteId, chunk, {
        now,
        requestId,
        ...options.smsOptions,
      });
      if (transport === "enqueued") stats.smsBatches.enqueued += 1;
      else stats.smsBatches.inline += 1;
    }
  }

  return stats;
}

/* -------------------------------------------------------------------------- *
 * Fan-out: one event → notifications rows, one tenant transaction
 * -------------------------------------------------------------------------- */

interface FanOutOutcome {
  created: number;
  skipped: number;
}

async function fanOutEvent(
  event: ClaimedEvent,
  now: Date,
  requestId: string,
): Promise<FanOutOutcome> {
  const handler = resolveEventHandler(event.eventType);
  if (handler === undefined) {
    // Poison: emitting modules must register a handler in the same PR.
    throw new AppError(
      "NTF_EVENT_UNREGISTERED",
      `No event handler registered for '${event.eventType}'.`,
      500,
    );
  }
  const parsed = handler.payload.safeParse(event.payload);
  if (!parsed.success) {
    throw new AppError(
      "NTF_INVALID_PAYLOAD",
      `Payload for '${event.eventType}' failed its schema at fan-out.`,
      500,
      { cause: parsed.error },
    );
  }
  const payload = parsed.data as never;

  const ctx = engineTenantContext(event.instituteId, requestId);
  return withTenantTransaction(ctx, async (tx) => {
    const suppressReason =
      handler.suppressIf === undefined
        ? null
        : await handler.suppressIf(tx, event.instituteId, payload);
    const recipients = await handler.resolveRecipients(
      tx,
      event.instituteId,
      payload,
    );
    const templateKey = templateKeyFor(handler, payload);
    const [overrides, suppressions, locales] = await Promise.all([
      loadTemplateOverrides(tx, templateKey),
      loadSuppressions(tx, handler.category, recipients, now),
      loadDefaultLocales(tx),
    ]);

    const contentByLocale = new Map<string, EventContent>();
    const contentFor = (locale: string): EventContent => {
      let content = contentByLocale.get(locale);
      if (content === undefined) {
        content = handler.buildContent(payload, locale);
        contentByLocale.set(locale, content);
      }
      return content;
    };

    const rows: Prisma.NotificationCreateManyInput[] = [];
    let skippedCount = 0;
    for (const recipient of recipients) {
      const channels = recipient.channels ?? handler.channels;
      for (const channel of channels) {
        if (!handler.channels.includes(channel)) continue;

        let kind: "user" | "guardian";
        let recipientId: string;
        if (channel === "sms") {
          if (
            recipient.guardianPhone === undefined ||
            recipient.guardianId === undefined
          ) {
            continue; // nothing to dial
          }
          kind = "guardian";
          recipientId = recipient.guardianId;
        } else {
          if (recipient.userId === undefined) continue; // in_app/push need a user
          kind = "user";
          recipientId = recipient.userId;
        }

        const identity = kind === "user" ? `u:${recipientId}` : `g:${recipientId}`;
        const scope = recipient.dedupeScope ?? `${identity}:${event.dedupeKey}`;
        const dedupeKey = `${templateKey}:${channel}:${scope}`;
        const locale =
          recipient.locale ??
          (channel === "sms" ? locales.smsLocale : locales.uiLocale);
        const rendered = renderMessage(
          contentFor(locale),
          channel,
          locale,
          overrides,
          recipient,
        );

        const prefSuppressed = isSuppressed(
          suppressions,
          kind,
          recipientId,
          channel,
        );
        const skippedReason =
          suppressReason ?? (prefSuppressed ? "opt_out" : null);
        const status: "sent" | "queued" | "skipped" =
          skippedReason !== null
            ? "skipped"
            : channel === "in_app"
              ? "sent" // the row IS the delivery (09 §4.1)
              : "queued";
        if (status === "skipped") skippedCount += 1;

        rows.push({
          id: newId(),
          instituteId: event.instituteId,
          eventId: event.id,
          channel: channel satisfies NotificationChannelKey,
          templateKey,
          locale,
          recipientKind: kind,
          recipientId,
          recipientUserId: kind === "user" ? recipientId : null,
          phoneE164: channel === "sms" ? (recipient.guardianPhone ?? null) : null,
          title: rendered.title,
          body: rendered.body,
          data: contentFor(locale).data ?? Prisma.JsonNull,
          dedupeKey,
          status,
          skippedReason,
          sentAt: status === "sent" ? now : null,
          smsSegments:
            channel === "sms" ? countSmsSegments(rendered.body).segments : null,
          createdBy: SYSTEM_ACTOR_ID,
        });
      }
    }

    const created =
      rows.length === 0
        ? { count: 0 }
        : await tx.notification.createMany({ data: rows, skipDuplicates: true });

    await tx.outboxEvent.update({
      where: { id: event.id },
      data: { status: "processed", processedAt: now, lastError: null },
    });

    return { created: created.count, skipped: skippedCount };
  });
}

async function loadDefaultLocales(
  tx: TenantTransaction,
): Promise<{ uiLocale: string; smsLocale: string }> {
  const [settings, sms] = await Promise.all([
    tx.instituteSettings.findFirst({ select: { locale: true } }),
    tx.instituteSmsSettings.findFirst({ select: { defaultLocale: true } }),
  ]);
  const uiLocale = settings?.locale ?? "en";
  return { uiLocale, smsLocale: sms?.defaultLocale ?? uiLocale };
}
