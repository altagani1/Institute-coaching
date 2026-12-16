import { createRoute } from "@/server/http/create-route";
import { runDispatchAnnouncements } from "@/server/jobs/dispatch-announcements";

/**
 * `GET /api/v1/cron/dispatch-announcements` — the every-5-minutes Vercel Cron tick
 * (09 §5.2; 08 §3.3), `Authorization: Bearer CRON_SECRET`. Thin: delegates
 * to `src/server/jobs/dispatch-announcements.ts` (per-row conditional-UPDATE
 * claim scheduled→published + expiry flip + published-event emit + inline
 * outbox drain) and returns run stats.
 *
 * Manual re-run (ops): `curl -H "Authorization: Bearer $CRON_SECRET" …`.
 */
export const maxDuration = 300;

export const GET = createRoute({
  auth: "cron-secret",
  handler: async ({ requestId }) => runDispatchAnnouncements({ requestId }),
});
