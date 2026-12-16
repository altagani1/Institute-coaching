import type { Permission } from "@/lib/permissions";

/**
 * Notifications-module permission map (ADR-5 row 14: admin C R U D;
 * teacher R (own); receptionist C R). Inbox rows are additionally
 * OWNERSHIP-scoped in the DAL: every read/markRead filters
 * `recipient_user_id = session.userId` — `notifications:read` alone never
 * exposes another user's inbox. The delivery log / outbox health / template
 * editor surfaces (09 §7) add an admin ROLE gate on top of these base
 * permissions.
 */
export const NOTIFICATIONS_PERMISSIONS = {
  /** Own inbox, bell poll, own delivery status. */
  read: "notifications:read",
  /** Mark own rows read. */
  markRead: "notifications:read",
  /** Own channel preference toggles (self-service upsert). */
  managePreferences: "notifications:read",
  /** Own push subscriptions (subscribe/unsubscribe). */
  managePushSubscriptions: "notifications:read",
  /** Manual resend / re-emit flows (e.g. resendReceiptSms — 09 §7). */
  resend: "notifications:create",
  /** Template overrides editor + outbox re-drive (admin surfaces). */
  manageTemplates: "notifications:update",
  redriveOutbox: "notifications:update",
} as const satisfies Record<string, Permission>;
