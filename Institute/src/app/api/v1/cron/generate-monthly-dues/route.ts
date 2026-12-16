import { createRoute } from "@/server/http/create-route";
import { runGenerateMonthlyDues } from "@/server/jobs/generate-monthly-dues";

/**
 * `GET /api/v1/cron/generate-monthly-dues` — Vercel Cron tick (hourly;
 * 09 §5.2), `Authorization: Bearer CRON_SECRET`. Thin per 08 §0.1: delegates
 * to `src/server/jobs/generate-monthly-dues.ts` (hourly gate -> local 00:30
 * on `billing_day`; `job_runs('YYYY-MM')`;
 * `uq_fee_invoices_student_period` domain idempotency) and returns run stats.
 *
 * Manual re-run (ops): `curl -H "Authorization: Bearer $CRON_SECRET" …`.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runGenerateMonthlyDues({ requestId }),
});
