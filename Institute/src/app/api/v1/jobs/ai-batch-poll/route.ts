import { createRoute } from "@/server/http/create-route";
import {
  AiBatchPollBodySchema,
  pollAiBatch,
} from "@/server/jobs/ai-batch-poll";

/**
 * `POST /api/v1/jobs/ai-batch-poll` — QStash-delivered work (10 §7),
 * `Upstash-Signature` over the raw body. Enqueued as a 15-minute delayed
 * message at batch submission; a still-processing batch returns 503 so
 * QStash's per-message retries re-deliver until the batch ends, then the
 * results are ingested through the §5 validation ladder.
 * `job_runs(batch_id)` guards double ingestion.
 */
export const maxDuration = 300;

export const POST = createRoute({
  auth: "qstash-signature",
  body: AiBatchPollBodySchema,
  handler: async ({ body, requestId }) => pollAiBatch(body, requestId),
});
