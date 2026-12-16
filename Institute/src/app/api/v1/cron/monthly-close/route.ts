import { createRoute } from "@/server/http/create-route";
import { runMonthlyClose } from "@/server/jobs/monthly-close";

/**
 * `GET /api/v1/cron/monthly-close` — Vercel Cron tick (hourly; 09 §5.2),
 * `Authorization: Bearer CRON_SECRET`. Thin per 08 §0.1: delegates to
 * `src/server/jobs/monthly-close.ts` (hourly gate -> local 02:00; closes the
 * PRIOR month; `job_runs('YYYY-MM' of the closed period)`); a reconciliation-
 * blocked institute records a failed run + admin alert and re-attempts on the
 * next gated tick (skip + alert, 08 §2.5).
 *
 * Manual re-run (ops): `curl -H "Authorization: Bearer $CRON_SECRET" …`.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runMonthlyClose({ requestId }),
});
