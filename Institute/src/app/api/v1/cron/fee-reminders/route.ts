import { createRoute } from "@/server/http/create-route";
import { runFeeReminders } from "@/server/jobs/fee-reminders";

/**
 * `GET /api/v1/cron/fee-reminders` — hourly Vercel Cron tick (09 §5.2;
 * 08 §1.9), `Authorization: Bearer CRON_SECRET`. Thin: delegates to
 * `src/server/jobs/fee-reminders.ts` (hourly gate → local 09:00; one
 * `job_runs(local date)` claim per institute; the whole `[-3,0,+3,+7,+14]`
 * ladder emits `fees.reminder.triggered` events — dedupe
 * `fees.reminder.<stage>:<invoiceId>`) and returns run stats.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runFeeReminders({ requestId }),
});
