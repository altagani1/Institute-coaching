import { createRoute } from "@/server/http/create-route";
import { runBirthdayDigest } from "@/server/jobs/birthday-digest";

/**
 * `GET /api/v1/cron/birthday-digest` — hourly Vercel Cron tick (09 §5.2;
 * 07 §6.3), `Authorization: Bearer CRON_SECRET`. Thin: delegates to
 * `src/server/jobs/birthday-digest.ts` (hourly gate → local 07:00; students
 * only; ONE digest event per institute-day, dedupe
 * `birthdays:<institute>:<local date>`) and returns run stats.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runBirthdayDigest({ requestId }),
});
