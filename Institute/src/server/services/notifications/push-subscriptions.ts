import type { PushSubscribeInput } from "@/features/notifications/schemas";
import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";

// Wire-schema re-exports for the Route Handler (ADR-1: app imports the
// server core; module Zod schemas reach routes through it — same "one
// schema, two parses" contract as sync-protocol).
export {
  PushSubscribeInputSchema,
  PushUnsubscribeInputSchema,
} from "@/features/notifications/schemas";

/**
 * Push subscription lifecycle (09 §4.2, 02 §10 shape): upsert on the
 * globally-unique `endpoint`; re-subscribing clears `expired_at` (the send
 * path sets it on 404/410); an endpoint re-registered from a different login
 * follows the CURRENT user (shared devices — last login wins). Unsubscribe
 * deletes only the caller's own row.
 */

export async function upsertPushSubscription(
  ctx: TenantContext,
  input: PushSubscribeInput,
): Promise<{ id: string }> {
  return withTenantTransaction(ctx, async (tx) => {
    const row = await tx.pushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: {
        id: newId(),
        instituteId: ctx.instituteId,
        userId: ctx.userId,
        deviceId: input.deviceId ?? null,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        userAgent: input.userAgent ?? null,
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      },
      update: {
        userId: ctx.userId,
        deviceId: input.deviceId ?? null,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        userAgent: input.userAgent ?? null,
        expiredAt: null,
        updatedBy: ctx.userId,
      },
      select: { id: true },
    });
    return row;
  });
}

export async function deletePushSubscription(
  ctx: TenantContext,
  endpoint: string,
): Promise<{ deleted: number }> {
  return withTenantTransaction(ctx, async (tx) => {
    const result = await tx.pushSubscription.deleteMany({
      where: { endpoint, userId: ctx.userId },
    });
    return { deleted: result.count };
  });
}
