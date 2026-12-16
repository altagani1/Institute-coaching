import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { getGeneration } from "@/server/services/ai/ai-paper-service";

/**
 * `GET /api/v1/ai/generations/{id}` (10 §7): status/result poll — the
 * stream-loss fallback when the NDJSON connection drops mid-generation.
 * Session auth + `question-bank:read` (teacher own subjects re-checked in
 * the service).
 */
export const GET = createRoute({
  auth: "session",
  permission: "question-bank:read",
  rateLimit: "polling",
  handler: async ({ session, params, requestId }) => {
    const generationId = z.uuid().parse(params["id"]);
    const ctx = tenantContextFromSession(session, requestId);
    const generation = await getGeneration(ctx, generationId);
    return { data: generation };
  },
});
