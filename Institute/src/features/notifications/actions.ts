"use server";

import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext, requirePermission } from "@/server/dal/context";
import { withTenantTransaction } from "@/server/db/rls";
import {
  markAllOwnRead,
  markOwnRead,
} from "@/server/services/notifications/inbox";
import { setOwnPreference } from "@/server/services/notifications/preferences";

import { NOTIFICATIONS_PERMISSIONS } from "./permissions";
import {
  MarkReadInputSchema,
  SetPreferenceInputSchema,
  type MarkReadInput,
  type SetPreferenceInput,
} from "./schemas";

/**
 * Notifications Server Actions — ENGINE-owned half: the self-service
 * preference upsert (09 §1 `setPreference`). Inbox actions (`markRead`,
 * `markAllRead`, template overrides, outbox re-drive) belong to the inbox UI
 * slice and are ADDED here, one exported function each — same cooperative
 * single-file contract as `handlers/index.ts`.
 *
 * Preferences are strictly self-scoped: the row written is always
 * `(recipient_kind='user', recipient_id = session.userId)` — no permission
 * beyond an authenticated tenant session is needed, and no cross-user edit
 * surface exists.
 */

export async function setNotificationPreferenceAction(
  input: SetPreferenceInput,
): Promise<ActionResult<{ saved: true }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const parsed = SetPreferenceInputSchema.parse(input);
    await withTenantTransaction(ctx, (tx) =>
      setOwnPreference(tx, ctx, {
        channel: parsed.channel,
        category: parsed.category,
        optedOut: parsed.optedOut,
        mutedUntil: parsed.mutedUntil ?? null,
      }),
    );
    // No `updateTag`: preference reads are per-user and uncached (07 §6.3
    // row 12 — per-user data never enters 'use cache' scopes).
    return ok({ saved: true });
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

/* -------------------------------------------------------------------------- *
 * Inbox mark-read (09 §4.1) — own rows only
 * -------------------------------------------------------------------------- */

/**
 * Mark specific inbox rows read. Ownership is enforced in the DAL core
 * (`markOwnRead` pins `recipient_user_id = session.userId`), so foreign ids
 * are ignored, not errors — the returned `updated` count reflects only the
 * caller's own rows. No `updateTag`: the bell/inbox are uncached per-user
 * reads; the client invalidates its React Query keys instead (06 §6.2).
 */
export async function markNotificationsReadAction(
  input: MarkReadInput,
): Promise<ActionResult<{ updated: number }>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    requirePermission(ctx, NOTIFICATIONS_PERMISSIONS.markRead);
    const parsed = MarkReadInputSchema.parse(input);
    const updated = await withTenantTransaction(ctx, (tx) =>
      markOwnRead(tx, ctx, parsed.ids),
    );
    return ok({ updated });
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

/** Mark every own unread inbox row read (the bell's "mark all read"). */
export async function markAllNotificationsReadAction(): Promise<
  ActionResult<{ updated: number }>
> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    requirePermission(ctx, NOTIFICATIONS_PERMISSIONS.markRead);
    const updated = await withTenantTransaction(ctx, (tx) =>
      markAllOwnRead(tx, ctx),
    );
    return ok({ updated });
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}
