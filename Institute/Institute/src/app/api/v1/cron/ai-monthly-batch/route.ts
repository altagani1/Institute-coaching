import { createRoute } from "@/server/http/create-route";
import { runAiMonthlyBatch } from "@/server/jobs/ai-monthly-batch";

/**
 * `GET /api/v1/cron/ai-monthly-batch` — hourly Vercel Cron tick (10 §7;
 * 09 §5.2 catalog), `Authorization: Bearer CRON_SECRET`. Thin: delegates to
 * `src/server/jobs/ai-monthly-batch.ts` (institute-local 03:00 gate on/after
 * day 25; `job_runs('YYYY-MM')` makes re-ticks no-ops; ANTHROPIC_API_KEY
 * absent ⇒ clean `not_configured` outcome).
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runAiMonthlyBatch({ requestId }),
});
