import { createRoute } from "@/server/http/create-route";
import { runApplyLateFees } from "@/server/jobs/apply-late-fees";

/**
 * `GET /api/v1/cron/apply-late-fees` — Vercel Cron tick (hourly; 09 §5.2),
 * `Authorization: Bearer CRON_SECRET`. Thin per 08 §0.1: delegates to
 * `src/server/jobs/apply-late-fees.ts` (hourly gate -> local 01:30, after
 * dues; `job_runs(local date)`;
 * `uq_late_fee_applications_invoice_id_rule_id_applied_on` domain
 * idempotency) and returns run stats.
 *
 * Manual re-run (ops): `curl -H "Authorization: Bearer $CRON_SECRET" …`.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runApplyLateFees({ requestId }),
});
