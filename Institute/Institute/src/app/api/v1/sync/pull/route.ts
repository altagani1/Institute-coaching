import { PullRequestSchema } from "@/lib/sync-protocol";
import { createRoute } from "@/server/http/create-route";
import { pullChanges } from "@/server/services/sync";

/**
 * POST /api/v1/sync/pull (sync-decision §5) — role-bucketed row deltas since
 * the client's cursor, tombstones included, `resetBuckets` on scope/epoch
 * staleness. Read-only except the device `last_seen_at` touch.
 * Rate limit: 60/min per device (60 s timer + event-driven syncs).
 */
export const POST = createRoute({
  auth: "device-jwt",
  rateLimit: "sync-pull",
  body: PullRequestSchema,
  handler: ({ device, body, requestId }) =>
    pullChanges(device, body, requestId),
});
