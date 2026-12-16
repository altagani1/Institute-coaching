import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import {
  deletePushSubscription,
  PushSubscribeInputSchema,
  PushUnsubscribeInputSchema,
  upsertPushSubscription,
} from "@/server/services/notifications/push-subscriptions";

/**
 * Push subscription endpoints (09 §1/§4.2): the client's "Enable push"
 * toggle POSTs the `pushManager.subscribe(...)` result (upsert on endpoint;
 * the SW's `pushsubscriptionchange` handler re-POSTs); logout/toggle-off
 * DELETEs by endpoint (own row only). Session auth — any staff role manages
 * its OWN subscriptions (`notifications:read`); tenancy from the session,
 * enforced by RLS.
 */

export const POST = createRoute({
  auth: "session",
  permission: "notifications:read",
  rateLimit: "default",
  body: PushSubscribeInputSchema,
  handler: async ({ session, requestId, body }) => {
    const ctx = tenantContextFromSession(session, requestId);
    return upsertPushSubscription(ctx, body);
  },
});

export const DELETE = createRoute({
  auth: "session",
  permission: "notifications:read",
  rateLimit: "default",
  body: PushUnsubscribeInputSchema,
  handler: async ({ session, requestId, body }) => {
    const ctx = tenantContextFromSession(session, requestId);
    return deletePushSubscription(ctx, body.endpoint);
  },
});
