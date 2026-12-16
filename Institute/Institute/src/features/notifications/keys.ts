/**
 * React Query key factory (06 §6.2) — the notifications module's ONLY keys.
 * The bell poll and the inbox feed are server state (category O, online-only)
 * read via `GET /api/v1/notifications`; mark-read Server Actions invalidate
 * by the `all` prefix so both surfaces refresh together.
 */
export const notificationKeys = {
  all: ["notifications"] as const,
  bell: () => [...notificationKeys.all, "bell"] as const,
  inbox: (filter: "all" | "unread") =>
    [...notificationKeys.all, "inbox", filter] as const,
};
