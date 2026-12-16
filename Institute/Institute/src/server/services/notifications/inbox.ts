import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";

import type { InboxNotificationDto } from "@/features/notifications/schemas";

// Wire-schema re-export for the Route Handler (ADR-1: app imports the server
// core; module Zod schemas reach routes through it — the same pattern as
// push-subscriptions.ts).
export { ListInboxQuerySchema } from "@/features/notifications/schemas";

/**
 * Own-inbox reads + mark-read writes (09 §4.1) — the DAL core behind
 * `GET /api/v1/notifications`, the inbox RSC and the `markRead`/`markAllRead`
 * Server Actions. Every function is OWNERSHIP-scoped by construction:
 * the where-clause pins `channel = 'in_app' AND recipient_user_id = <caller>`,
 * so `notifications:read` alone can never read or flip another user's rows —
 * authz is the shape of the query, not a check around it.
 *
 * Reads are deliberately UNCACHED (per-user, session-derived — 07 §6.3
 * row 12): no `'use cache'` anywhere near this file.
 */

/* -------------------------------------------------------------------------- *
 * Keyset cursor — `<createdAt epoch-ms>:<id>`
 * -------------------------------------------------------------------------- */

/**
 * The feed orders by `(created_at DESC, id DESC)` and pages with a keyset
 * cursor instead of OFFSET: notifications are an append-only stream, and
 * offsets drift as new rows arrive between pages (06 §7 cursor rule).
 * The id tiebreak makes the ordering total (fan-out inserts share a
 * timestamp within a batch).
 */
export interface InboxCursor {
  createdAt: Date;
  id: string;
}

export function encodeInboxCursor(cursor: InboxCursor): string {
  return `${cursor.createdAt.getTime()}:${cursor.id}`;
}

/** Returns `null` for anything malformed — callers treat that as page one. */
export function decodeInboxCursor(raw: string): InboxCursor | null {
  const match = /^(\d{1,15}):([0-9a-fA-F-]{36})$/u.exec(raw);
  const [, millisRaw, id] = match ?? [];
  if (millisRaw === undefined || id === undefined) return null;
  const millis = Number(millisRaw);
  if (!Number.isSafeInteger(millis)) return null;
  return { createdAt: new Date(millis), id };
}

/* -------------------------------------------------------------------------- *
 * Reads
 * -------------------------------------------------------------------------- */

const INBOX_SELECT = {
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

export function toInboxDto(row: InboxRow): InboxNotificationDto {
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

export interface ListInboxPageOptions {
  unreadOnly: boolean;
  limit: number;
  cursor?: string | undefined;
}

/**
 * One keyset page of the caller's in-app feed, newest first. Fetches
 * `limit + 1` rows to decide whether a next page exists without a second
 * count query.
 */
export async function listOwnInboxPage(
  tx: TenantTransaction,
  userId: string,
  options: ListInboxPageOptions,
): Promise<{ items: InboxNotificationDto[]; nextCursor: string | null }> {
  const cursor =
    options.cursor === undefined ? null : decodeInboxCursor(options.cursor);
  const rows: InboxRow[] = await tx.notification.findMany({
    where: {
      channel: "in_app",
      recipientUserId: userId,
      ...(options.unreadOnly ? { readAt: null } : {}),
      ...(cursor === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }),
    },
    select: INBOX_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: options.limit + 1,
  });

  const page = rows.slice(0, options.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > options.limit && last !== undefined
      ? encodeInboxCursor({ createdAt: last.createdAt, id: last.id })
      : null;
  return { items: page.map(toInboxDto), nextCursor };
}

/** The caller's unread badge count (bell poll; cheap partial-indexed count). */
export async function countOwnUnread(
  tx: TenantTransaction,
  userId: string,
): Promise<number> {
  return tx.notification.count({
    where: { channel: "in_app", recipientUserId: userId, readAt: null },
  });
}

/* -------------------------------------------------------------------------- *
 * Mark read (own rows only)
 * -------------------------------------------------------------------------- */

/**
 * Mark specific own rows read. Ids belonging to other users (or non-in-app
 * rows) are silently ignored by the where-clause — the caller learns only
 * how many of ITS OWN rows flipped, never whether a foreign id exists.
 */
export async function markOwnRead(
  tx: TenantTransaction,
  ctx: TenantContext,
  ids: readonly string[],
): Promise<number> {
  const result = await tx.notification.updateMany({
    where: {
      id: { in: [...ids] },
      channel: "in_app",
      recipientUserId: ctx.userId,
      readAt: null,
    },
    data: {
      readAt: new Date(),
      updatedBy: ctx.userId,
      version: { increment: 1 },
    },
  });
  return result.count;
}

/** Mark every own unread row read (the bell's "mark all read"). */
export async function markAllOwnRead(
  tx: TenantTransaction,
  ctx: TenantContext,
): Promise<number> {
  const result = await tx.notification.updateMany({
    where: { channel: "in_app", recipientUserId: ctx.userId, readAt: null },
    data: {
      readAt: new Date(),
      updatedBy: ctx.userId,
      version: { increment: 1 },
    },
  });
  return result.count;
}
