import { z } from "zod";

/**
 * Notifications-module contract (09 §1 `schemas.ts`) — Zod shapes shared by
 * the engine (server services, Route Handlers) and the inbox/settings UI.
 * Read DTOs for the bell/inbox are typed here so the UI agent renders
 * against a stable contract (`queries.ts` returns these shapes).
 */

/* -------------------------------------------------------------------------- *
 * Enums (mirror Prisma notification_channel / preference categories)
 * -------------------------------------------------------------------------- */

export const NOTIFICATION_CHANNELS = ["in_app", "sms", "push"] as const;
export type NotificationChannelValue = (typeof NOTIFICATION_CHANNELS)[number];

/** Preference categories (02 §10; 'all' = every category). */
export const NOTIFICATION_CATEGORIES = [
  "all",
  "fees",
  "announcements",
  "results",
  "students",
  "expenses",
] as const;
export type NotificationCategoryValue =
  (typeof NOTIFICATION_CATEGORIES)[number];

/* -------------------------------------------------------------------------- *
 * Preferences (self-service per-user channel toggles)
 * -------------------------------------------------------------------------- */

export const SetPreferenceInputSchema = z.object({
  channel: z.enum(NOTIFICATION_CHANNELS),
  category: z.enum(NOTIFICATION_CATEGORIES),
  optedOut: z.boolean(),
  /** Temporary mute; `null`/omitted clears it. */
  mutedUntil: z.coerce.date().nullable().optional(),
});
export type SetPreferenceInput = z.infer<typeof SetPreferenceInputSchema>;

export interface PreferenceDto {
  channel: NotificationChannelValue;
  category: string;
  optedOut: boolean;
  mutedUntil: string | null; // ISO instant
}

/* -------------------------------------------------------------------------- *
 * Push subscriptions (02 §10 shape; 09 §4.2 lifecycle)
 * -------------------------------------------------------------------------- */

export const PushSubscribeInputSchema = z.object({
  endpoint: z.url().max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512),
  }),
  userAgent: z.string().max(512).optional(),
  /** Optional link to sync_devices. */
  deviceId: z.uuid().optional(),
});
export type PushSubscribeInput = z.infer<typeof PushSubscribeInputSchema>;

export const PushUnsubscribeInputSchema = z.object({
  endpoint: z.url().max(2048),
});
export type PushUnsubscribeInput = z.infer<typeof PushUnsubscribeInputSchema>;

/* -------------------------------------------------------------------------- *
 * QStash worker body (POST /api/v1/jobs/deliver-sms)
 * -------------------------------------------------------------------------- */

export const DeliverSmsJobBodySchema = z.object({
  instituteId: z.uuid(),
  notificationIds: z.array(z.uuid()).min(1).max(100),
});
export type DeliverSmsJobBody = z.infer<typeof DeliverSmsJobBodySchema>;

/* -------------------------------------------------------------------------- *
 * Inbox / bell read contracts (RSC + GET /api/v1/notifications)
 * -------------------------------------------------------------------------- */

export const ListInboxQuerySchema = z.object({
  /** `1`/`true` → unread only (bell). */
  unread: z
    .union([z.literal("1"), z.literal("true"), z.literal("0"), z.literal("false")])
    .optional()
    .transform((value) => value === "1" || value === "true"),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  /**
   * Keyset cursor for the inbox infinite scroll (03 catalog `?cursor=`):
   * `<createdAt epoch-ms>:<uuid>` of the last row of the previous page.
   * Opaque to clients — produced by the server, echoed back verbatim.
   */
  cursor: z
    .string()
    .regex(/^\d{1,15}:[0-9a-fA-F-]{36}$/u)
    .optional(),
});
export type ListInboxQuery = z.infer<typeof ListInboxQuerySchema>;

/** Mark-read Server Action input (own rows only — enforced in the DAL). */
export const MarkReadInputSchema = z.object({
  ids: z.array(z.uuid()).min(1).max(100),
});
export type MarkReadInput = z.infer<typeof MarkReadInputSchema>;

/** One in-app inbox row (rendered snapshot — immutable evidence). */
export interface InboxNotificationDto {
  id: string;
  templateKey: string;
  title: string | null;
  body: string;
  /** Deep-link payload (e.g. `{ url: "/fees/defaulters" }`). */
  data: unknown;
  readAt: string | null; // ISO instant
  createdAt: string; // ISO instant
}

/** Bell poll payload (unread count + latest N). */
export interface BellSnapshotDto {
  unreadCount: number;
  latest: InboxNotificationDto[];
}

/**
 * One page of the own-inbox feed (`GET /api/v1/notifications`): the bell
 * polls it with a small limit; the inbox page walks `nextCursor`.
 * `unreadCount` rides along on every page — it is one cheap indexed count
 * and saves the bell a second request.
 */
export interface InboxPageDto {
  unreadCount: number;
  items: InboxNotificationDto[];
  /** Keyset cursor for the next page, or `null` at the end of the feed. */
  nextCursor: string | null;
}
