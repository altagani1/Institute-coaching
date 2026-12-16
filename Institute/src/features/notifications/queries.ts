import "server-only";

import type {
  BellSnapshotDto,
  InboxNotificationDto,
  InboxPageDto,
  PreferenceDto,
} from "@/features/notifications/schemas";
import { buildTenantContext } from "@/server/dal/context";
import { withTenantTransaction } from "@/server/db/rls";
import {
  countOwnUnread,
  listOwnInboxPage,
} from "@/server/services/notifications/inbox";
import { listOwnPreferences } from "@/server/services/notifications/preferences";

/**
 * Notifications read contracts (09 §4.1) — ENGINE-owned reads the inbox UI
 * agent renders against: per-user, session-derived, deliberately UNCACHED
 * (no `'use cache'`; 07 §6.3 row 12). The bell Route Handler and the inbox
 * RSC both call these. Every query is ownership-scoped:
 * `recipient_user_id = session.userId` — `notifications:read` alone never
 * exposes another user's rows.
 */

const inboxSelect = {
  id: true,
  templateKey: true,
  title: true,
  body: true,
  data: true,
  readAt: true,
  createdAt: true,
} as const;

interface InboxRow {
  id: string;
  templateKey: string;
  title: string | null;
  body: string;
  data: unknown;
  readAt: Date | null;
  createdAt: Date;
}

function toDto(row: InboxRow): InboxNotificationDto {
  return {
    id: row.id,
    templateKey: row.templateKey,
    title: row.title,
    body: row.body,
    data: row.data,
    readAt: row.readAt === null ? null : row.readAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/** Own inbox page: latest in-app rows (rendered snapshots), newest first. */
export async function listInboxNotifications(options?: {
  unreadOnly?: boolean;
  limit?: number;
}): Promise<InboxNotificationDto[]> {
  const ctx = await buildTenantContext();
  const rows = await withTenantTransaction(ctx, (tx) =>
    tx.notification.findMany({
      where: {
        channel: "in_app",
        recipientUserId: ctx.userId,
        ...(options?.unreadOnly === true ? { readAt: null } : {}),
      },
      select: inboxSelect,
      orderBy: { createdAt: "desc" },
      take: Math.min(options?.limit ?? 20, 50),
    }),
  );
  return rows.map(toDto);
}

/** Bell poll payload: unread count + latest 10 (09 §4.1). */
export async function getBellSnapshot(): Promise<BellSnapshotDto> {
  const ctx = await buildTenantContext();
  return withTenantTransaction(ctx, async (tx) => {
    const [unreadCount, latest] = await Promise.all([
      tx.notification.count({
        where: {
          channel: "in_app",
          recipientUserId: ctx.userId,
          readAt: null,
        },
      }),
      tx.notification.findMany({
        where: { channel: "in_app", recipientUserId: ctx.userId },
        select: inboxSelect,
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
    ]);
    return { unreadCount, latest: latest.map(toDto) };
  });
}

/**
 * One keyset page of the own-inbox feed + unread badge count — the RSC-side
 * twin of `GET /api/v1/notifications` (the Route Handler builds its context
 * from the route kit instead of `buildTenantContext`, but both run the same
 * `inbox.ts` core, so pagination and ownership scoping cannot drift).
 */
export async function getInboxPage(options?: {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<InboxPageDto> {
  const ctx = await buildTenantContext();
  return withTenantTransaction(ctx, async (tx) => {
    const [unreadCount, page] = await Promise.all([
      countOwnUnread(tx, ctx.userId),
      listOwnInboxPage(tx, ctx.userId, {
        unreadOnly: options?.unreadOnly === true,
        limit: Math.min(options?.limit ?? 20, 50),
        cursor: options?.cursor,
      }),
    ]);
    return { unreadCount, items: page.items, nextCursor: page.nextCursor };
  });
}

/** Own preference rows (settings screen; absence of a row = default-on). */
export async function getOwnNotificationPreferences(): Promise<
  PreferenceDto[]
> {
  const ctx = await buildTenantContext();
  const rows = await withTenantTransaction(ctx, (tx) =>
    listOwnPreferences(tx, ctx),
  );
  return rows.map((row) => ({
    channel: row.channel,
    category: row.category,
    optedOut: row.optedOut,
    mutedUntil: row.mutedUntil === null ? null : row.mutedUntil.toISOString(),
  }));
}
