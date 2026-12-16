import webpush, { WebPushError } from "web-push";

import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import {
  engineTenantContext,
  SYSTEM_ACTOR_ID,
} from "@/server/services/notifications/context";
import {
  classifyFailure,
  nextPushAttempt,
  PUSH_MAX_ATTEMPTS,
} from "@/server/services/notifications/retry";

/**
 * Web Push channel (09 §4.2): platform-wide VAPID keys from env, sent inline
 * by the dispatcher (cheap, fire-and-mostly-forget). DEGRADES GRACEFULLY:
 * when the VAPID env is unset (dev default), queued push rows become
 * first-class `skipped` rows (`skipped_reason = 'not_configured'`) — never a
 * crash, never a silent drop. A `404/410` from the push service expires the
 * subscription (the send path is the garbage collector); one retry on 5xx,
 * then failed (09 §6 row 5). Push is staff convenience — never the only
 * channel for anything that matters.
 */

export interface WebPushConfig {
  publicKey: string | undefined;
  privateKey: string | undefined;
  subject: string | undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * VAPID material from env (public key is the NEXT_PUBLIC_ one — one platform
 * pair). Read via `process.env` — the same pattern create-route.ts uses for
 * QStash keys — so the lazily-cached `env` parse never freezes a missing
 * optional key for the process.
 */
export function webPushConfigFromEnv(): WebPushConfig {
  return {
    publicKey: nonEmpty(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY),
    privateKey: nonEmpty(process.env.VAPID_PRIVATE_KEY),
    subject: nonEmpty(process.env.VAPID_SUBJECT),
  };
}

export function isWebPushConfigured(
  config: WebPushConfig,
): config is { publicKey: string; privateKey: string; subject: string } {
  return (
    config.publicKey !== undefined &&
    config.privateKey !== undefined &&
    config.subject !== undefined
  );
}

/** Outcome of one physical push to one subscription endpoint. */
export type PushSendOutcome =
  | { status: "sent" }
  | { status: "gone" } // 404/410 — prune the subscription
  | { status: "failed"; errorCode: string; retryable: boolean };

/** Transport seam — the real web-push call; tests inject a fake. */
export type PushSender = (
  subscription: { endpoint: string; p256dh: string; auth: string },
  payload: string,
  config: { publicKey: string; privateKey: string; subject: string },
) => Promise<PushSendOutcome>;

/** Pure mapping: push-service error → outcome (unit-tested; 09 §6 row 5). */
export function pushOutcomeFromError(error: unknown): PushSendOutcome {
  if (error instanceof WebPushError) {
    if (error.statusCode === 404 || error.statusCode === 410) {
      return { status: "gone" };
    }
    return {
      status: "failed",
      errorCode: `NTF_PUSH_${error.statusCode}`,
      retryable: error.statusCode >= 500,
    };
  }
  return {
    status: "failed",
    errorCode: "NTF_PROVIDER_UNAVAILABLE",
    retryable: classifyFailure(error) === "retryable",
  };
}

export const webPushSender: PushSender = async (
  subscription,
  payload,
  config,
) => {
  try {
    await webpush.sendNotification(
      {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      },
      payload,
      {
        vapidDetails: {
          subject: config.subject,
          publicKey: config.publicKey,
          privateKey: config.privateKey,
        },
        TTL: 3600,
      },
    );
    return { status: "sent" };
  } catch (error) {
    return pushOutcomeFromError(error);
  }
};

export interface PushDeliveryStats {
  claimed: number;
  sent: number;
  failed: number;
  requeued: number;
  skipped: number;
  subscriptionsExpired: number;
}

export interface DeliverPushOptions {
  now?: Date;
  requestId?: string;
  /** Test seams. */
  config?: WebPushConfig;
  sender?: PushSender;
}

/**
 * Deliver queued push notifications for one institute (dispatcher inline
 * path). Status CAS (`queued → sending`) keeps overlapping drains harmless;
 * one summary delivery row per notification attempt.
 */
export async function deliverPushBatch(
  instituteId: string,
  notificationIds: readonly string[],
  options: DeliverPushOptions = {},
): Promise<PushDeliveryStats> {
  const now = options.now ?? new Date();
  const requestId = options.requestId ?? "deliver-push";
  const config = options.config ?? webPushConfigFromEnv();
  const sender = options.sender ?? webPushSender;
  const ctx = engineTenantContext(instituteId, requestId);
  const stats: PushDeliveryStats = {
    claimed: 0,
    sent: 0,
    failed: 0,
    requeued: 0,
    skipped: 0,
    subscriptionsExpired: 0,
  };
  if (notificationIds.length === 0) return stats;

  // Graceful degrade (binding): unset VAPID = skipped-with-reason, no I/O.
  if (!isWebPushConfigured(config)) {
    const skipped = await withTenantTransaction(ctx, (tx) =>
      tx.notification.updateMany({
        where: {
          id: { in: [...notificationIds] },
          channel: "push",
          status: "queued",
        },
        data: {
          status: "skipped",
          skippedReason: "not_configured",
          updatedBy: SYSTEM_ACTOR_ID,
        },
      }),
    );
    stats.skipped = skipped.count;
    return stats;
  }

  interface ClaimedPushRow {
    id: string;
    recipientUserId: string | null;
    title: string | null;
    body: string;
    dedupeKey: string;
    data: unknown;
    attempts: number;
  }

  const claimed = await withTenantTransaction(ctx, async (tx) => {
    const rows = await tx.$queryRaw<ClaimedPushRow[]>`
      UPDATE notifications
         SET status = 'sending', attempts = attempts + 1, updated_at = now()
       WHERE id = ANY(${[...notificationIds]}::uuid[])
         AND channel = 'push'
         AND status = 'queued'
         AND (scheduled_for IS NULL OR scheduled_for <= ${now})
       RETURNING id,
                 recipient_user_id AS "recipientUserId",
                 title,
                 body,
                 dedupe_key AS "dedupeKey",
                 data,
                 attempts`;
    const userIds = [
      ...new Set(
        rows
          .map((row) => row.recipientUserId)
          .filter((id): id is string => id !== null),
      ),
    ];
    const subscriptions =
      userIds.length === 0
        ? []
        : await tx.pushSubscription.findMany({
            where: { userId: { in: userIds }, expiredAt: null },
            select: {
              id: true,
              userId: true,
              endpoint: true,
              p256dh: true,
              auth: true,
            },
          });
    return { rows, subscriptions };
  });
  stats.claimed = claimed.rows.length;
  if (claimed.rows.length === 0) return stats;

  const subsByUser = new Map<string, typeof claimed.subscriptions>();
  for (const sub of claimed.subscriptions) {
    const list = subsByUser.get(sub.userId) ?? [];
    list.push(sub);
    subsByUser.set(sub.userId, list);
  }

  // Network I/O outside transactions; ≤2 KB payloads (09 §4.2).
  interface NotificationOutcome {
    row: ClaimedPushRow;
    anySent: boolean;
    anyRetryable: boolean;
    hadSubscription: boolean;
    goneSubscriptionIds: string[];
    errorCode: string | null;
  }
  const outcomes: NotificationOutcome[] = [];
  for (const row of claimed.rows) {
    const subs =
      row.recipientUserId === null
        ? []
        : (subsByUser.get(row.recipientUserId) ?? []);
    const outcome: NotificationOutcome = {
      row,
      anySent: false,
      anyRetryable: false,
      hadSubscription: subs.length > 0,
      goneSubscriptionIds: [],
      errorCode: null,
    };
    const payload = JSON.stringify({
      notificationId: row.id,
      title: row.title ?? "Notification",
      body: row.body,
      tag: row.dedupeKey,
      data: row.data ?? null,
    });
    for (const sub of subs) {
      const result = await sender(sub, payload, config);
      if (result.status === "sent") outcome.anySent = true;
      else if (result.status === "gone") {
        outcome.goneSubscriptionIds.push(sub.id);
      } else {
        outcome.errorCode = result.errorCode;
        if (result.retryable) outcome.anyRetryable = true;
      }
    }
    outcomes.push(outcome);
  }

  await withTenantTransaction(ctx, async (tx) => {
    for (const outcome of outcomes) {
      const { row } = outcome;
      // One summary delivery row per notification attempt (uq attempt_no).
      await tx.notificationDelivery.create({
        data: {
          id: newId(),
          instituteId,
          notificationId: row.id,
          attemptNo: row.attempts,
          provider: "webpush",
          status: outcome.anySent ? "sent" : "failed",
          errorCode: outcome.anySent
            ? null
            : outcome.hadSubscription
              ? (outcome.errorCode ?? "NTF_SUBSCRIPTION_GONE")
              : "NTF_NO_SUBSCRIPTION",
          requestedAt: now,
          completedAt: new Date(),
          createdBy: SYSTEM_ACTOR_ID,
        },
      });

      if (outcome.goneSubscriptionIds.length > 0) {
        const expired = await tx.pushSubscription.updateMany({
          where: { id: { in: outcome.goneSubscriptionIds }, expiredAt: null },
          data: { expiredAt: now, updatedBy: SYSTEM_ACTOR_ID },
        });
        stats.subscriptionsExpired += expired.count;
      }

      if (outcome.anySent) {
        await tx.notification.update({
          where: { id: row.id },
          data: {
            status: "sent",
            sentAt: now,
            lastErrorCode: null,
            updatedBy: SYSTEM_ACTOR_ID,
          },
        });
        stats.sent += 1;
        continue;
      }
      if (!outcome.hadSubscription) {
        // Nothing to dial — a staff member who never enabled push. Skipped,
        // visible, terminal (subscribing later doesn't resurrect old rows).
        await tx.notification.update({
          where: { id: row.id },
          data: {
            status: "skipped",
            skippedReason: "no_subscription",
            updatedBy: SYSTEM_ACTOR_ID,
          },
        });
        stats.skipped += 1;
        continue;
      }
      const decision = nextPushAttempt(
        Math.min(row.attempts, PUSH_MAX_ATTEMPTS),
        outcome.anyRetryable ? "retryable" : "terminal",
      );
      await tx.notification.update({
        where: { id: row.id },
        data:
          decision === "retry"
            ? {
                status: "queued",
                lastErrorCode: outcome.errorCode,
                updatedBy: SYSTEM_ACTOR_ID,
              }
            : {
                status: "failed",
                failedAt: now,
                lastErrorCode: outcome.errorCode ?? "NTF_SUBSCRIPTION_GONE",
                updatedBy: SYSTEM_ACTOR_ID,
              },
      });
      if (decision === "retry") stats.requeued += 1;
      else stats.failed += 1;
    }
  });

  return stats;
}
