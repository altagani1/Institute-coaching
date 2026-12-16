import { createRoute } from "@/server/http/create-route";
import { runMaterializeRecurringExpenses } from "@/server/jobs/materialize-recurring-expenses";

/**
 * `GET /api/v1/cron/materialize-recurring-expenses` — Vercel Cron tick
 * (hourly; 09 §5.2), `Authorization: Bearer CRON_SECRET`. Thin per 08 §0.1:
 * delegates to `src/server/jobs/materialize-recurring-expenses.ts` and
 * returns the run stats. Re-ticks are no-ops through the `job_runs` gate.
 *
 * Manual re-run (ops): `curl -H "Authorization: Bearer $CRON_SECRET" …`.
 */
export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) =>
    runMaterializeRecurringExpenses({ requestId }),
});
