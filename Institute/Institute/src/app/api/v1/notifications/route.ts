import { tenantContextFromSession } from "@/server/dal/context";
import { withTenantTransaction } from "@/server/db/rls";
import { createRoute } from "@/server/http/create-route";
import {
  countOwnUnread,
  ListInboxQuerySchema,
  listOwnInboxPage,
} from "@/server/services/notifications/inbox";

/**
 * GET /api/v1/notifications (03 catalog; 09 §4.1) — the bell poll and the
 * inbox infinite scroll. React Query polls it every 60 s while the tab is
 * visible (+ focus refetch); the inbox walks `?cursor=` keyset pages.
 * Dynamic by default in Next 16 — every poll is a fresh read; per-user rows
 * never enter `'use cache'` scopes. Ownership is enforced in the DAL core
 * (`recipient_user_id = session.userId`); `polling` rate policy = 60/min
 * per user (03 §6).
 */
export const GET = createRoute({
  auth: "session",
  permission: "notifications:read",
  rateLimit: "polling",
  query: ListInboxQuerySchema,
  handler: async ({ session, requestId, query }) => {
    const ctx = tenantContextFromSession(session, requestId);
    const page = await withTenantTransaction(ctx, async (tx) => {
      const [unreadCount, { items, nextCursor }] = await Promise.all([
        countOwnUnread(tx, ctx.userId),
        listOwnInboxPage(tx, ctx.userId, {
          unreadOnly: query.unread,
          limit: query.limit,
          cursor: query.cursor,
        }),
      ]);
      return { unreadCount, items, nextCursor };
    });
    return { data: page };
  },
});
