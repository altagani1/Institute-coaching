import { newId } from "@/lib/ids";
import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import type {
  EventRecipient,
  NotificationChannelKey,
} from "@/server/services/notifications/registry";

/**
 * `notification_preferences` (09 §2.2): opt-out / mute rows; ABSENCE of a
 * row = default-on. The fan-out consults these per (recipient, channel) with
 * category fallback (`category = event category OR 'all'`); suppressed sends
 * become first-class `skipped` rows (`skipped_reason = 'opt_out'`), never
 * silent drops.
 */

export type RecipientKindKey = "user" | "guardian";

function suppressionKey(
  kind: RecipientKindKey,
  recipientId: string,
  channel: NotificationChannelKey,
): string {
  return `${kind}:${recipientId}:${channel}`;
}

/**
 * Load the active suppressions relevant to a fan-out: a Set of
 * `kind:recipientId:channel` keys where an opt-out (or unexpired mute)
 * exists for the event's category or for `'all'`.
 */
export async function loadSuppressions(
  tx: TenantTransaction,
  category: string,
  recipients: readonly EventRecipient[],
  now: Date,
): Promise<ReadonlySet<string>> {
  const userIds = recipients
    .map((r) => r.userId)
    .filter((id): id is string => id !== undefined);
  const guardianIds = recipients
    .map((r) => r.guardianId)
    .filter((id): id is string => id !== undefined);
  if (userIds.length === 0 && guardianIds.length === 0) return new Set();

  const rows = await tx.notificationPreference.findMany({
    where: {
      category: { in: [category, "all"] },
      OR: [
        ...(userIds.length > 0
          ? [{ recipientKind: "user" as const, recipientId: { in: userIds } }]
          : []),
        ...(guardianIds.length > 0
          ? [
              {
                recipientKind: "guardian" as const,
                recipientId: { in: guardianIds },
              },
            ]
          : []),
      ],
    },
    select: {
      recipientKind: true,
      recipientId: true,
      channel: true,
      optedOut: true,
      mutedUntil: true,
    },
  });

  const suppressed = new Set<string>();
  for (const row of rows) {
    const active =
      row.optedOut || (row.mutedUntil !== null && row.mutedUntil > now);
    if (!active) continue;
    suppressed.add(suppressionKey(row.recipientKind, row.recipientId, row.channel));
  }
  return suppressed;
}

/** Is this (recipient, channel) suppressed in a loaded suppression set? */
export function isSuppressed(
  suppressions: ReadonlySet<string>,
  kind: RecipientKindKey,
  recipientId: string,
  channel: NotificationChannelKey,
): boolean {
  return suppressions.has(suppressionKey(kind, recipientId, channel));
}

/* -------------------------------------------------------------------------- *
 * Self-service upsert (per-user channel toggles — the Server Action core)
 * -------------------------------------------------------------------------- */

export interface SetPreferenceInput {
  channel: NotificationChannelKey;
  category: string;
  optedOut: boolean;
  mutedUntil?: Date | null;
}

/**
 * Upsert the CALLER's own preference row (self-service: `recipient_kind =
 * 'user'`, `recipient_id = ctx.userId` — no cross-user editing surface
 * here). Guardian opt-outs arrive via reception flows in a later stage.
 */
export async function setOwnPreference(
  tx: TenantTransaction,
  ctx: TenantContext,
  input: SetPreferenceInput,
): Promise<void> {
  await tx.notificationPreference.upsert({
    where: {
      instituteId_recipientKind_recipientId_channel_category: {
        instituteId: ctx.instituteId,
        recipientKind: "user",
        recipientId: ctx.userId,
        channel: input.channel,
        category: input.category,
      },
    },
    create: {
      id: newId(),
      instituteId: ctx.instituteId,
      recipientKind: "user",
      recipientId: ctx.userId,
      channel: input.channel,
      category: input.category,
      optedOut: input.optedOut,
      mutedUntil: input.mutedUntil ?? null,
      createdBy: ctx.userId,
      updatedBy: ctx.userId,
    },
    update: {
      optedOut: input.optedOut,
      mutedUntil: input.mutedUntil ?? null,
      updatedBy: ctx.userId,
    },
  });
}

/** The caller's own preference rows (read helper for the settings UI). */
export async function listOwnPreferences(
  tx: TenantTransaction,
  ctx: TenantContext,
): Promise<
  Array<{
    channel: NotificationChannelKey;
    category: string;
    optedOut: boolean;
    mutedUntil: Date | null;
  }>
> {
  const rows = await tx.notificationPreference.findMany({
    where: { recipientKind: "user", recipientId: ctx.userId },
    select: {
      channel: true,
      category: true,
      optedOut: true,
      mutedUntil: true,
    },
    orderBy: [{ category: "asc" }, { channel: "asc" }],
  });
  return rows;
}
