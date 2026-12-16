import { revalidateTag } from "next/cache";
import { after } from "next/server";

import { AppError } from "@/lib/errors";
import { PUSH_BATCH_MAX_BYTES, PushRequestSchema } from "@/lib/sync-protocol";
import { createRoute } from "@/server/http/create-route";
import { applyPush } from "@/server/services/sync";
import { syncInvalidationTags } from "@/server/services/sync/invalidation";

/**
 * POST /api/v1/sync/push (sync-decision §5) — apply an ordered mutation
 * batch. Strict per-device FIFO, `(deviceId, mutationId)` idempotency, one
 * transaction per mutation, poison dead-lettering; semantics live in
 * `src/server/services/sync/push.ts`.
 *
 * Dynamic by default (Next 16 route handler, POST — never cached); the
 * service worker bypasses `/api/v1/sync/*` entirely (05 §1.3).
 * Rate limit: 30/min per device. Batch caps: ≤ 200 mutations (schema) and
 * ≤ 800 KB (checked here; Vercel's 4.5 MB is the hard transport cap).
 *
 * Post-ack side effect (07 §0 / 06 §2.2): applied/held mutations invalidate
 * the same cache tags their online Server-Action twins `updateTag`, via
 * `revalidateTag(tag, 'max')` scheduled with `after()` so the device's ack
 * is never delayed by cache bookkeeping. Mapping: services/sync/invalidation.
 */
export const POST = createRoute({
  auth: "device-jwt",
  rateLimit: "sync-push",
  body: PushRequestSchema,
  handler: async ({ device, body, request, requestId }) => {
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (contentLength > PUSH_BATCH_MAX_BYTES) {
      throw new AppError(
        "VAL_PAYLOAD_TOO_LARGE",
        `Push batches are capped at ${PUSH_BATCH_MAX_BYTES} bytes.`,
        413,
      );
    }
    const response = await applyPush(device, body, requestId);
    if (device.instituteId !== null) {
      const tags = syncInvalidationTags(
        device.instituteId,
        body.mutations,
        response.results,
      );
      if (tags.length > 0) {
        after(() => {
          for (const tag of tags) revalidateTag(tag, "max");
        });
      }
    }
    return response;
  },
});
