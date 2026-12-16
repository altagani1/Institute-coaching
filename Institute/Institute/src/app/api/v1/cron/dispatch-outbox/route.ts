import { createRoute } from "@/server/http/create-route";
import { runDispatchOutbox } from "@/server/jobs/dispatch-outbox";

/**
 * `GET /api/v1/cron/dispatch-outbox` — the MINUTELY Vercel Cron tick
 * (09 §5.2 row 1), `Authorization: Bearer CRON_SECRET`. Thin: delegates to
 * `src/server/jobs/dispatch-outbox.ts` (Redis `SET NX` stampede lock →
 * `drainOutbox`: SKIP-LOCKED claim batch 100 → fan-out → push inline → SMS
 * batches to the deliver-sms path) and returns drain stats.
 *
 * Manual re-run (ops): `curl -H "Authorization: Bearer $CRON_SECRET" …`.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runDispatchOutbox({ requestId }),
});
