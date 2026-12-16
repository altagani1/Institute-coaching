# Production scheduler — cron-job.org (Vercel Hobby variant)

## Why this exists

The job catalog needs minutely and hourly ticks, but **Vercel Hobby only
accepts daily crons** — a `vercel.json` with sub-daily `crons` entries fails
the deploy outright. This deployment therefore declares **no Vercel crons**
(`vercel.json` keeps only its `$schema`) and drives the schedules from
[cron-job.org](https://cron-job.org) instead: the free tier allows
per-minute schedules and custom request headers, which is everything the
catalog needs.

**The application is unchanged.** The Route Handlers under `/api/v1/cron/*`
are scheduler-agnostic — they authenticate every call via
`Authorization: Bearer CRON_SECRET`, no matter who sends it.
`docs/architecture/09-notifications.md` §5.2 remains the normative catalog
(job keys, schedules, owners, semantics); the **only** thing that differs in
this deployment variant is *which scheduler fires the HTTP requests*.

## Setup (one-time, ~5 minutes)

1. Create a free account at <https://console.cron-job.org>.
2. Create an API key: Console → **Settings** → **API** → create key.
3. Run the setup script with your deployed origin and that key
   (`CRON_SECRET` is read from the environment or `.env` — it must be the
   same value configured on the Vercel project):

   ```bash
   node scripts/setup-scheduler.mjs \
     --app-url https://your-app.vercel.app \
     --api-key <cron-job.org API key>
   ```

   Add `--dry-run` to print the exact job payloads without calling the API.
   The script is **idempotent**: it lists existing jobs first and updates
   (rather than duplicates) any whose title starts with `institute-erp:` —
   re-run it after changing the app URL or rotating `CRON_SECRET`.
   First-run note: cron-job.org limits job creation to 5/minute (and the
   free API to ~100 requests/day), so the initial run throttles itself and
   takes about two minutes.
4. Verify in the dashboard: 9 enabled jobs titled `institute-erp:<key>`,
   timezone UTC; each job's execution history should show HTTP 200 after
   its next tick.

## The job catalog (manual fallback)

If you ever need to create the jobs by hand (dashboard → "Create cronjob"),
this is the complete, exact catalog. Every job: **method GET**, **timezone
UTC**, header `Authorization: Bearer <CRON_SECRET>`.

| Job (title) | URL path | Schedule (cron, UTC) |
| --- | --- | --- |
| `institute-erp:dispatch-outbox` | `/api/v1/cron/dispatch-outbox` | `* * * * *` (every minute) |
| `institute-erp:dispatch-announcements` | `/api/v1/cron/dispatch-announcements` | `*/5 * * * *` |
| `institute-erp:generate-monthly-dues` | `/api/v1/cron/generate-monthly-dues` | `30 * * * *` |
| `institute-erp:apply-late-fees` | `/api/v1/cron/apply-late-fees` | `30 * * * *` |
| `institute-erp:fee-reminders` | `/api/v1/cron/fee-reminders` | `0 * * * *` |
| `institute-erp:birthday-digest` | `/api/v1/cron/birthday-digest` | `0 * * * *` |
| `institute-erp:monthly-close` | `/api/v1/cron/monthly-close` | `0 * * * *` |
| `institute-erp:materialize-recurring-expenses` | `/api/v1/cron/materialize-recurring-expenses` | `0 * * * *` |
| `institute-erp:ai-monthly-batch` | `/api/v1/cron/ai-monthly-batch` | `0 * * * *` |

**Timezone must stay UTC.** The hourly jobs fan out internally on
*institute-local* time (each handler decides which institutes are due at
this UTC hour); the tick cadence itself must keep Vercel Cron's UTC
semantics or that gating shifts. cron-job.org sets timezone per job — the
script pins `"UTC"` explicitly on every one.

## Monitoring

- **cron-job.org side:** each job records an execution history (status,
  latency, response) — `saveResponses` is enabled by the script. Turn on
  per-job **failure notifications** (job → Notifications) to get emailed
  when a tick starts failing or the job auto-disables after repeated
  failures.
- **App side:** every tick acquires a `job_runs` row per period
  (`ON CONFLICT DO NOTHING`), so re-ticks and overlaps are safe no-ops and
  a failed period is re-attempted by the next tick. The `job_runs` table is
  the ground truth for "did period X actually run" — check it (or the
  handler's JSON response, visible in cron-job.org's history) when
  investigating a gap.
- Manual re-run of any job (also works in local dev):

  ```bash
  curl -H "Authorization: Bearer $CRON_SECRET" \
    https://your-app.vercel.app/api/v1/cron/<job-key>
  ```

## If you later upgrade to Vercel Pro

Sub-daily crons become available again. Delete the cron-job.org jobs (or
disable them) and restore this block to `vercel.json` — it is the exact
catalog this document replaced:

```json
"crons": [
  { "path": "/api/v1/cron/dispatch-outbox", "schedule": "* * * * *" },
  {
    "path": "/api/v1/cron/dispatch-announcements",
    "schedule": "*/5 * * * *"
  },
  { "path": "/api/v1/cron/generate-monthly-dues", "schedule": "30 * * * *" },
  { "path": "/api/v1/cron/apply-late-fees", "schedule": "30 * * * *" },
  { "path": "/api/v1/cron/fee-reminders", "schedule": "0 * * * *" },
  { "path": "/api/v1/cron/birthday-digest", "schedule": "0 * * * *" },
  { "path": "/api/v1/cron/monthly-close", "schedule": "0 * * * *" },
  {
    "path": "/api/v1/cron/materialize-recurring-expenses",
    "schedule": "0 * * * *"
  },
  { "path": "/api/v1/cron/ai-monthly-batch", "schedule": "0 * * * *" }
]
```

No app change is needed in either direction — only the scheduler moves.
