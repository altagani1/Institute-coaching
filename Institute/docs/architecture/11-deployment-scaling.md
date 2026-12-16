# 11 — Deployment, Performance & Scalability

**Status:** Accepted · **Date:** 2026-07-26 · **Conforms to:** `00-foundations.md` (all ADRs), `context/sync-decision.md` (sync spec owns client-version gates, epoch, outbox semantics), `01-overview.md` (D7: QStash adopted; Supabase chosen over Neon for Storage co-location; extraction seams table).

This document owns: hosting topology, environments and configuration, connection pooling, CI/CD and migration discipline, observability, backup/DR, the performance playbook, and the 50 → 50,000-student scaling narrative.

---

## 1. Production topology

```mermaid
flowchart TB
  subgraph CLIENTS["Client fleet (PWA)"]
    PWA["Browser / installed PWA<br/>Dexie mirror + outbox · Serwist SW"]
  end

  subgraph GH["GitHub"]
    REPO["Repo (main + PRs)"]
    GA["GitHub Actions<br/>CI · migrate gate · prod deploy<br/>nightly pg_dump · k6 weekly"]
  end

  subgraph VERCEL["Vercel — region sin1 (Singapore, = DB region), Fluid compute"]
    PROD["Production deployment<br/>Next.js 16.2 · proxy.ts (Node)"]
    STG["Staging (custom environment, branch: main)"]
    PREV["Preview deployments (per PR)"]
    VCRON["Vercel Cron → /api/v1/cron/*<br/>(CRON_SECRET)"]
    VCDN["Vercel CDN / static assets"]
  end

  subgraph SUPA["Supabase — region ap-southeast-1 (Singapore)"]
    SV["Supavisor pooler<br/>:6543 transaction · :5432 session"]
    PG[("Postgres 17 + RLS<br/>PITR (WAL streaming)<br/>daily platform backups")]
    SST[("Storage buckets<br/>photos · docs · attachments")]
    BR[("Preview branches (per PR)")]
    SV --> PG
  end

  subgraph UPSTASH["Upstash"]
    RED[("Redis — rate limits, idempotency replay,<br/>push + cron locks, hot aggregates")]
    QS["QStash — durable delivery,<br/>retry + DLQ"]
  end

  SENTRY["Sentry<br/>client + server + SW · tracing · releases"]
  AXIOM["Axiom<br/>log drain"]
  BSTACK["Better Stack<br/>uptime checks"]
  SMSGW["SMS gateway (PK aggregator)"]
  ANTH["Anthropic API<br/>@anthropic-ai/sdk"]
  R2[("Cloudflare R2<br/>encrypted pg_dump + Storage mirror")]

  PWA -->|"HTTPS · sync push/pull (JWT)"| PROD
  REPO --> GA
  GA -->|"vercel deploy --prebuilt --prod"| PROD
  REPO -->|"Vercel Git integration"| PREV
  REPO -->|"merge to main"| STG
  PREV -.->|"branch DATABASE_URL"| BR
  PROD -->|"Prisma over :6543 (tx mode)"| SV
  GA -->|"prisma migrate deploy over :5432"| SV
  PROD --> SST
  PROD --> RED
  PROD -->|"enqueue jobs"| QS
  QS -->|"signed callback POST"| PROD
  VCRON --> PROD
  PROD --> SMSGW
  SMSGW -->|"delivery webhook"| PROD
  PROD --> ANTH
  PROD -.->|"errors · traces"| SENTRY
  PWA -.->|"errors (incl. SW)"| SENTRY
  PROD -.->|"log drain"| AXIOM
  BSTACK -.->|"uptime GET /api/v1/health"| PROD
  GA -->|"nightly dump · weekly rclone"| R2
```

**Region pinning (decision).** Vercel functions are pinned via `vercel.json` `"regions"` to **the Supabase project's own region** — app→DB latency is sub-millisecond in-region and the DAL's transaction-wrapped RLS queries (§3) make app↔DB round trips the dominant latency term, so co-locating functions with the *database* matters more than shaving client RTT. This section originally prescribed the pairing `bom1` + `ap-south-1` (Mumbai; Pakistan → Mumbai client RTT ~40–60 ms) and rejected Singapore as "+50 ms to both legs for no benefit" — but the project was **actually provisioned in `ap-southeast-1` (Singapore)** (the `aws-0-ap-southeast-1.pooler.supabase.com` host in `DATABASE_URL` encodes the region), so the deployed pin is `"regions": ["sin1"]`. If the database is ever migrated to `ap-south-1`, flip the pin to `bom1` in the same deploy — a functions region that differs from the database region reintroduces cross-region round trips (the 2026-07 P2028 incident ran unpinned in default `iad1`: ~200 ms/round trip, §3). **Rejected:** multi-region functions — pointless with a single-region database.

**One deployable.** Everything server-side is the single Next.js app (ADR-1). Vercel Cron provides ticks; QStash provides durable delivery (D7). The SW never intercepts `/api/v1/sync/*` (sync spec §8), so no CDN or SW layer sits between the outbox and Postgres.

---

## 2. Environments

| Env | App | Database | Storage/Redis/QStash | Purpose |
|---|---|---|---|---|
| **local** | `next dev` (Turbopack) | **Supabase CLI (`supabase start`)** — local Postgres + Storage + Studio in Docker | local Storage from CLI; Upstash dev database (free) or `@upstash/redis` HTTP mock; QStash dev server (`npx @upstash/qstash-cli dev`) | day-to-day dev with full RLS + Storage parity |
| **preview** | Vercel preview deployment per PR (Git integration) | **Supabase preview branch per PR** (GitHub integration; credentials auto-injected into the Vercel preview env) | shared `institute-erp-preview` Upstash db, key-prefixed per branch; QStash disabled (jobs logged, not sent) | review UX + run migrations against a disposable DB |
| **staging** | Vercel **custom environment** `staging`, tracks `main`, own domain `staging.institute-erp.app` | dedicated Supabase project `institute-erp-staging` (Micro) | dedicated Upstash db + QStash (SMS driver = `fake` logger) | long-lived soak env: SW update flow, Dexie migrations, `MIN_CLIENT_SCHEMA` gates need devices that outlive a PR |
| **production** | Vercel production, deployed **only** by the GitHub Actions release job | Supabase project `institute-erp-prod` (Pro, PITR) | production Upstash + QStash; real SMS driver | — |

**Preview DB strategy (decision): Supabase preview branches, not Neon branching.** The requirements allow "Supabase (or Neon)"; `01-overview.md` already chose Supabase for Storage co-location. Adopting Neon *only for previews* would mean a second vendor, no Storage/RLS parity in previews (Supavisor vs Neon's pooler behave differently), and a second migration target. Supabase preview branches run each PR's `prisma migrate deploy` against a disposable branch seeded by `prisma/seed/` (synthetic data only — **never** production data in previews), and the Vercel integration wires `DATABASE_URL`/`DIRECT_URL` into the preview deployment automatically. Cost is hourly per active branch and bounded by auto-deleting branches when the PR closes. **Rejected:** one shared preview database (concurrent PRs' migrations collide; a bad migration poisons every open PR).

**Staging exists (decision).** A pure preview→production flow is fine for stateless apps; it is not fine here because the riskiest changes — service-worker updates, Dexie `version(n).upgrade()` migrations, `opSchema` up-converters, raising `MIN_CLIENT_SCHEMA` — only exhibit their failure modes on *devices with existing state*. Staging keeps a small permanent device fleet (two Android tablets + one desktop profile with weeks of outbox history) that every release soaks on before the production tag.

### 2.1 Environment-variable matrix

All server env vars are parsed by `src/lib/env.ts` (Zod, fail-fast at boot, per ADR-9). `NEXT_PUBLIC_*` is reserved for genuinely public values.

| Variable | local | preview | staging | prod | Notes |
|---|---|---|---|---|---|
| `DATABASE_URL` | CLI-local :54322 | branch pooler URL (auto-injected) | staging pooler :6543 | prod pooler :6543 | pool config lives in `src/server/db/client.ts` — `connection_limit`/`pool_timeout` URL params are inert with the pg driver adapter (§3) |
| `DIRECT_URL` | CLI-local | branch session URL | :5432 session mode | :5432 session mode | Prisma `directUrl`; migrations/dumps only |
| `AUTH_SECRET`, `AUTH_URL` | dev value | per-env | per-env | prod secret | Auth.js v5 |
| `UPSTASH_REDIS_REST_URL/_TOKEN` | dev db | preview db | staging db | prod db | HTTP client, serverless-safe |
| `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | dev server | unset (driver: log) | staging | prod | callback signature verification |
| `CRON_SECRET` | dev | unset | staging | prod | shared-secret gate on `/api/v1/cron/*` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | CLI-local | branch | staging | prod | Storage access; service key is server-only, never `NEXT_PUBLIC` |
| `SMS_PROVIDER`, `SMS_API_KEY`, `SMS_SENDER_ID` | `fake` | `fake` | `fake` | real aggregator | driver selection per notification doc |
| `ANTHROPIC_API_KEY` | personal dev key | unset (AI mocked) | staging key (low limit) | prod key | |
| `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN` | unset | DSN only | DSN | DSN; auth token CI-only | auth token uploads sourcemaps in CI, never a runtime var |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | dev pair | dev pair | staging pair | prod pair | Web Push |
| `MIN_CLIENT_SCHEMA`, `MIN_CLIENT_BUILD` | 0 | 0 | mirrors prod | governed by sync spec §8 raise procedure | read at runtime by sync handlers |
| `SLACK_ALERT_WEBHOOK` | unset | unset | staging channel | `#erp-alerts` | health-scan cron (§5) |
| `BACKUP_R2_ACCESS_KEY/_SECRET/_BUCKET` | — | — | — | GitHub Actions secret only | never present in Vercel |

**Secret handling.** (1) Vercel env vars marked *Sensitive* (write-only) for all credentials; (2) GitHub Actions secrets live in GitHub **Environments** (`staging`, `production`) — the `production` environment requires a manual reviewer approval, which is the human gate on the release job; (3) rotation quarterly and on any offboarding, tracked in a `SECURITY-runbook`; (4) `.env.example` is checked in and is the contract for `src/lib/env.ts`; (5) the Supabase `service_role` key and `SENTRY_AUTH_TOKEN` never reach the client bundle — enforced by the `server-only` import in `src/server/` and a CI grep for `NEXT_PUBLIC_` misuse.

---

## 3. Connection pooling: Prisma on serverless

**Decision.** Prisma connects through **Supavisor in transaction mode (port 6543)**; `directUrl` points at **session mode (port 5432)** and is used only by `prisma migrate deploy`, `prisma db seed`, and the nightly `pg_dump`. Two DB roles, named per `04-auth-security.md` §5: `app_runtime` (non-`BYPASSRLS`, no `DELETE` on `fee_payments`/`expense_vouchers`, `statement_timeout = 10s`) for the app, `app_migrator` (object owner) for migrations — per ADR-2/ADR-6.

> **Amended 2026-07 (P2028 incident).** This section originally prescribed `?pgbouncer=true&connection_limit=3&pool_timeout=10` on `DATABASE_URL`. Those URL params configure Prisma's retired native-engine pool and are **ignored by the Prisma 7 `pg` driver adapter** — the `pg` Pool constructed in `src/server/db/client.ts` (`max`, `connectionTimeoutMillis`) is what actually governs per-instance connections. The code had shipped with `max: 2`, and the first-login burst (a cold /dashboard = ~13 concurrent widget transactions + the sync engine's register→bootstrap→pull chain + the bell, every statement paying a pooler round trip) starved the two slots past the transaction `maxWait` (5 s) → repeated `P2028`. Compounding it, the shipped `vercel.json` had NO `"regions"` key, so functions ran in the default `iad1` while the database sat in `ap-southeast-1` (Singapore — the region the project was actually provisioned in; §1's original Mumbai plan never was): ~200 ms per app→DB round trip instead of §1's assumed sub-ms — measured against the burst rig, `max: 2` fails from ~75–100 ms/round-trip and collapses (17× P2028) at 200 ms. Fixes: `vercel.json` now pins functions to the database's actual region (`"regions": ["sin1"]`, §1 as amended); pool numbers below were re-derived; the burst is pinned by `src/test/integration/first-login-burst.itest.ts` (latency-injecting proxy, prod pool shape).

**Why transaction mode works for us, and its caveats:**

- **RLS GUC is safe:** ADR-2's `SET LOCAL app.institute_id` is transaction-scoped, which is exactly the granularity Supavisor multiplexes at. The Prisma client extension wraps every DAL call in `$transaction([SET LOCAL…, query…])`, so no query can observe another tenant's GUC. Cost: every read is an interactive transaction (one extra round trip) — acceptable in-region (<1 ms), and the DAL batches all reads for one RSC render into a single transaction where possible.
- **Prepared statements:** transaction mode cannot hold named prepared statements across pooled transactions; `?pgbouncer=true` makes Prisma avoid/deallocate them. Do not remove this flag "because it works locally" — it fails only under pool reuse in production.
- **Session state is forbidden:** no session-level `SET`, no session advisory locks (the sync spec deliberately uses the `institute_sync_counters` **row lock**, not advisory locks — this is why), no `LISTEN/NOTIFY` from app code.
- **Per-instance `pg` pool `max = 10`, not 1–3:** with Vercel Fluid compute an instance serves concurrent requests, and the worst confirmed fan-out is the first-login burst — ~13 concurrent widget transactions per cold dashboard render (one per `'use cache'` widget) overlapping the sync first-run chain and the notification bell. 2 was starvation by construction (measured: the render tail exceeds `maxWait` 5 s from ~40 ms RTT — inside Supavisor's real 20–60 ms band); 10 drains the same burst in ≤ 2 waves with a sub-second tail. Client connections are cheap at the pooler (that is Supavisor's job); the scarce resource is server-side backends, which `default_pool_size` still bounds. `connectionTimeoutMillis` is set ABOVE `maxWait` so starvation keeps surfacing as the canonical `P2028`, while a dead database still fails in bounded time.

**Connection budget math (production, Small compute):**

| Quantity | Value | Reasoning |
|---|---|---|
| Peak concurrent function executions | ~40 | morning attendance surge: ~150 devices sync within 10 min (jittered) + ~30 staff browsing |
| Live Fluid instances at that peak | ~12 | instance reuse/concurrency ≈ 3–4 requests per instance |
| Client connections to Supavisor | ≤ 120 | 12 instances × pool `max=10` (client.ts) — under the client-connection ceiling (~200 free tier, ~400 Small compute) |
| Supavisor → Postgres `default_pool_size` | 20 | serverside multiplexing target; raise toward 40 with compute size |
| Direct (session/:5432) budget | ≤ 10 of ~90 | migrations 2, nightly dump 2, Supabase dashboard 2, headroom 4 |
| Alert threshold | 80% pool utilization | metric #9 in §5 |

The failure mode to watch is not client connections (Supavisor absorbs thousands) but **server-side pool saturation** — long transactions holding pooled backends. Mitigations already in the design: money handlers are short single-row serializable transactions; pull queries are `LIMIT 1000` index scans; `statement_timeout = 10s` on `app_runtime`; exports that need longer run under a dedicated `app_reports` role (30 s) and are the first extraction seam candidates (§8.5).

---

## 4. CI/CD — GitHub Actions

**Deployment ownership (decision):** Vercel's Git integration owns **preview** and **staging** deploys (zero-config, per-PR DB branches wired by the Supabase integration). GitHub Actions owns the **production** release end-to-end, because production needs an ordered `migrate → deploy → smoke → tag` sequence with a human gate, which Git-push auto-deploy cannot express. Production auto-deploy from `main` is disabled in Vercel.

### 4.1 Pipeline stages

Workflow `.github/workflows/ci.yml` (every PR + `main`) and `release.yml` (manual dispatch → `production` GitHub Environment approval):

| # | Stage | Command / detail | Gate |
|---|---|---|---|
| 1 | install | `pnpm install --frozen-lockfile`, pnpm store cache | lockfile drift fails |
| 2 | lint | `eslint .` (flat config — Next 16 removed `next lint`; `next build` no longer lints) + `eslint-plugin-boundaries` module-isolation rules + `NEXT_PUBLIC_` misuse grep | zero errors |
| 3 | typecheck | `tsc --noEmit` (strict) | zero errors |
| 4 | unit | `vitest run --project unit` — money/date/HLC/permission-catalog/Zod-schema tests | 100% pass |
| 5 | integration | service container `postgres:17-alpine`; `prisma migrate deploy` + `prisma db seed`; `vitest run --project integration` — repositories, services, **RLS isolation suite** (connects as non-BYPASSRLS role, proves cross-tenant reads return zero rows), sync rebase handlers, up-converters | 100% pass |
| 6 | migration hygiene | `prisma migrate diff --from-migrations --to-schema-datamodel --exit-code` (drift check); naming check: every migration dir matches `^\d+_(expand|contract|data)_` | drift or unclassified migration fails |
| 7 | build | `pnpm build:sw` (esbuild compiles `src/offline/sw.ts` → Serwist SW — Turbopack does not run webpack plugins) then `vercel build` (Turbopack); Sentry sourcemap upload with release = build tag | build succeeds |
| 8 | **migrate gate** (release only) | `prisma migrate deploy` against production `DIRECT_URL`; job aborts release on failure — the app is never deployed against an unmigrated schema | exit 0 |
| 9 | deploy (release only) | `vercel deploy --prebuilt --prod` | — |
| 10 | e2e smoke (release only) | Playwright vs production URL, tagged `@smoke` (~4 min): login → create student → record payment + receipt number → mark attendance → **offline round-trip** (context offline → queue payment → online → assert official receipt replaces provisional) → dashboard renders | pass or auto-rollback (§4.3) |
| 11 | release tag | git tag `v2026.07.26-1` (== `clientBuild` format from sync spec §5 — one identifier across git, Sentry, `sync_devices.client_build`) + Sentry release finalize | — |

Staging runs stages 1–7 on every merge to `main`, then `migrate deploy` + auto-deploy to the staging environment — so staging *is* the rehearsal of stages 8–9.

### 4.2 Migration safety rules (binding)

The offline fleet makes this stricter than ordinary expand-contract: at any moment, devices hold **queued mutations at up to two `opSchema` generations old** (sync spec §8, G2) and browsers hold **app builds up to 14 days old**. A migration must therefore be compatible with the previous app build *and* with payloads the up-converters still accept.

1. **Every migration is classified** in its directory name: `expand_` (additive), `contract_` (destructive), `data_` (backfill). CI stage 6 enforces the prefix.
2. **Expand rules:** new columns are nullable or defaulted; `NOT NULL` arrives in a later release after backfill; new tables/indexes freely; enum values appended, never removed.
3. **Contract preconditions (all required):** (a) ≥ 14 days since the release that stopped writing the old shape (the offline window); (b) fleet confirmation — `SELECT min(client_schema_version) FROM sync_devices WHERE last_seen_at > now() - interval '14 days'` at or above target; (c) `MIN_CLIENT_SCHEMA` raised first, via the sync spec's `426 SYNC_UPGRADE_REQUIRED` flow; (d) no retained up-converter (last 2 generations, ≥ 30 days) still reads the dropped column.
4. **No renames, ever.** Rename = add new column (expand) → dual-write in services → backfill (`data_`) → switch reads → drop old (contract, after rule 3).
5. **N-1 compatibility:** every migration must keep the *previous* production build working — this is what makes Vercel instant rollback (§4.3) always safe.
6. **Backfills** run as batched `data_` scripts (`UPDATE … WHERE id IN (SELECT … LIMIT 5000)` loops) outside long transactions.
7. **Big-table indexes:** Prisma migrations run inside a transaction, so `CREATE INDEX CONCURRENTLY` cannot live in one. Runbook: apply concurrently out-of-band via `psql` on `DIRECT_URL`, then `prisma migrate resolve --applied` the placeholder migration. Applies to `attendance_entries`, `fee_payments`, `audit_logs` once they pass ~5 M rows.
8. **Roll-forward only.** No down migrations exist; a bad migration is corrected by the next migration (or, for data corruption, PITR — §6).

### 4.3 Rollback story

| Layer | Mechanism | Time | Notes |
|---|---|---|---|
| App code | Vercel **instant rollback** to previous deployment (automated if smoke stage fails) | < 5 min | always safe due to rule 5 (N-1 schema compatibility) |
| Schema | roll forward with a corrective migration | < 1 h | never `migrate reset`, never manual prod DDL outside the runbook in rule 7 |
| Data | PITR restore + **epoch bump** (§6) | 2–4 h | last resort |
| Service worker | old SWs keep working (sync path bypasses SW); a broken SW is replaced by shipping the next SW (clients pick it up on navigation). Kill switch: deploy a pass-through no-op SW | next visit | never raise `MIN_CLIENT_SCHEMA` as a "fix" — that strands the fleet |
| Queued offline payloads | server up-converters, retained ≥ 30 days | n/a | rollback never rewrites client outboxes (G2) |

---

## 5. Monitoring, logging & the sync-health dashboard

**Error tracking — Sentry (`@sentry/nextjs`)** in three surfaces: (1) **server** via `instrumentation.ts` (`register()` + `onRequestError`), tracing sampled at 10%, `requestId` and `institute_id` as tags (joins Sentry ↔ structured logs ↔ `audit_logs`); (2) **client** via `instrumentation-client.ts`, Replay off by default (CNIC/phone PII risk — see Open questions), release = build tag; (3) **service worker** — `src/offline/sw.ts` initializes the browser SDK with the fetch transport (no DOM dependency) and hooks `self.addEventListener('error'|'unhandledrejection')`, tagged `surface:sw` + SW build hash, so a broken SW rollout is visible within minutes.

**Structured logs.** `pino` JSON to stdout from `src/server/` (`{ level, msg, requestId, instituteId, userId, module, code, durationMs }` — never CNIC/phone/token values); Vercel **Log Drain → Axiom** (chosen over Better Stack in `03-backend-api.md` §3) for retention (30 days) and search; Vercel's built-in observability covers function duration, cold starts, and invocation counts per route.

**Uptime.** Better Stack monitors: `GET /api/v1/health` every 60 s from two regions — the handler checks `SELECT 1` through the pooler, Redis `PING`, and returns `{ ok, build, minClientSchema }`; plus a daily assertion that Vercel Cron ticks ran (metric #12).

**Sync-health dashboard.** Rendered in the platform module at `src/app/(platform)/sync-health/` from the `sync_*` tables — no separate metrics store. Alert evaluation runs in `/api/v1/cron/health-scan` (Vercel Cron, every 5 min), posting to `SLACK_ALERT_WEBHOOK` and Sentry.

| # | Metric | Source | Warn / Page |
|---|---|---|---|
| 1 | **Outbox depth** — max pending mutations per device (client-reported `pendingCount` on every push, stored on `sync_devices`) | `sync_devices` | > 100 for 6 h / > 500 |
| 2 | **Oldest unsynced mutation age** per device | client-reported HLC of head entry | > 24 h / > 72 h (cash at risk on a device) |
| 3 | **Push apply latency** p95 per mutation | handler timing → logs | > 500 ms / > 2 s sustained 15 min |
| 4 | **Mutation reject rate** — `rejected`+dead per 1,000 applied | `sync_mutations` | > 0.5% / > 2% |
| 5 | **Dead letters unresolved** (incl. `SYNC_SUPERSEDED`) | `sync_dead_letters` | any > 24 h / any `fees.*` > 4 h |
| 6 | **Held payments unresolved** (`FEE_POSSIBLE_DUPLICATE`) | `fee_payments.status='held'` | any > 48 h / > 5 per institute |
| 7 | **Conflict rate** — `sync_conflicts` per 1,000 mutations | `sync_conflicts` | > 2% / > 5% (device clock or UX problem) |
| 8 | **Stale devices** — `last_seen_at` > 7 d with non-zero last-known outbox | `sync_devices` | weekly digest / > 14 d (offline window breach) |
| 9 | **DB pool utilization** + connection errors | Supabase metrics API + `P2024` count in logs | > 80% / > 95% or any `P2024` burst |
| 10 | **Fleet schema-version floor** — `min(client_schema_version)` of 14-day-active devices vs `MIN_CLIENT_SCHEMA` | `sync_devices` | blocks contract migrations (rule 3b) — surfaced, not paged |
| 11 | **SMS delivery failure rate** + QStash DLQ depth | delivery webhooks + QStash API | > 5% / DLQ > 0 for 1 h |
| 12 | **Cron completeness** — invoice run, reminder tick, retention executed | `job_runs` run ledger (08 §0.1 / 09 §2.2) | any missed daily tick pages |

Severity routing: *page* → Slack `@here` + Sentry alert; *warn* → Slack message; metrics 1–2 and 6 also surface per-institute inside the admin app (sync spec §9 already mandates the device-staleness dashboard — this is the platform-wide rollup).

---

## 6. Backups & disaster recovery

| Layer | Mechanism | Schedule | Retention |
|---|---|---|---|
| PITR | Supabase PITR add-on (WAL streaming) | continuous | 7-day window |
| Logical dumps | GitHub Actions scheduled workflow: `pg_dump --format=custom` over `DIRECT_URL`, encrypted with `age`, uploaded to **Cloudflare R2** (separate vendor, separate credentials) | nightly 02:00 PKT | 30 daily + 12 monthly |
| Storage buckets | `rclone sync` Supabase Storage → R2 versioned bucket | weekly full + nightly incremental | 90 days of versions |
| Supabase platform backups | included daily snapshot (Pro) | daily | 7 days (belt-and-suspenders) |
| Config | `.env.example` + Vercel/GitHub env exports (values in 1Password vault) | on change | — |

**RPO/RTO targets by scenario:**

| Scenario | Recovery | RPO | RTO |
|---|---|---|---|
| Bad deploy | Vercel instant rollback | 0 | < 10 min |
| Bad migration / data corruption | PITR restore to pre-incident point + epoch bump | ≤ 5 min | ≤ 4 h |
| Supabase project loss / region outage | restore latest dump into a new project (any region), repoint `DATABASE_URL` | ≤ 24 h (dump) or ≤ 5 min if PITR usable | ≤ 8 h |
| Full provider loss (Supabase account) | R2 dumps → any Postgres 17 | ≤ 24 h | ≤ 24 h |

**The offline fleet is part of DR — and PITR must respect the sync protocol.** Restoring Postgres to an earlier point rewinds `row_version` counters and `sync_mutations` watermarks that devices have already observed; devices would silently miss or duplicate state. The **restore runbook is therefore binding**: after any restore, run `UPDATE institute_sync_counters SET epoch = epoch + 1` (all affected institutes). Per sync spec §5, clients with a stale `epoch` perform a full re-bootstrap; devices whose outbox holds mutations the restore erased will re-push them — `(deviceId, mutationId)` idempotency no longer matches (rows are gone), so they re-apply cleanly, **recovering work the backup lost**. Caveat documented in the runbook: re-applied payments receive new official receipt numbers (provisional numbers persist as the searchable alias), and the incident report must reconcile the affected number-sequence range for auditors.

**Drills.** Quarterly: scripted restore of the latest R2 dump into a scratch Docker Postgres; run the integration suite plus row-count/`sum(amount_paisa)` parity checks against production; timed against the RTO table. Annually: full game-day on staging — PITR restore, epoch bump, verify a seeded device fleet re-bootstraps and replays a queued payment. A backup that has never been restored is a hope, not a backup.

---

## 7. Performance playbook

Mapped to the requirements' performance list (SSR, RSC, caching, pagination, infinite scroll, image optimization, lazy loading, virtualization, DB optimization, indexes, Redis, CDN):

| Requirement | Standard (binding) |
|---|---|
| SSR / RSC | Offline-capable screens read **Dexie only** (`useLiveQuery`) — their speed budget is IndexedDB, not the network. Online-only screens are RSC + DAL with Suspense streaming; `cacheComponents: true` gives every route a static shell with streamed dynamic holes |
| Caching | `'use cache'` profiles below; session values passed as arguments (never `cookies()` inside cached scopes) |
| Pagination | **Keyset only** — cursor `(created_at, id)` (or `row_version` for sync), `LIMIT 50`. `OFFSET` is forbidden in list queries; CI greps `skip:` usage in repositories |
| Infinite scroll | React Query `useInfiniteQuery` over Route Handlers for online lists (reports, audit browser); Dexie windowed `liveQuery` offline |
| Image optimization | `next/image` with `images.remotePatterns` = Supabase Storage host only; default `qualities: [75]` and 4 h `minimumCacheTTL` kept; photos are downscaled client-side to ≤ 1280 px before direct-to-Storage upload (`03-backend-api.md` §8 — files never pass through the Next.js server), so list views never move megapixels |
| Lazy loading | `next/dynamic` for chart bundles (dashboard), PDF generation, the command palette, and the AI-paper UI — none belong in the shared bundle |
| Virtualization | `@tanstack/react-virtual` mandatory for any table that can exceed 100 rows (student lists, ledgers, attendance registers, mark sheets) |
| DB optimization | every composite index leads with `institute_id` (ADR-2); `idx_<table>_institute_id_row_version` on all synced tables; partial unique indexes for soft delete (ADR-6); EXPLAIN workflow below |
| Redis | exactly the five narrow uses inventoried in `03-backend-api.md` §4.3: rate-limit state, idempotency replay cache, per-device sync push locks, dashboard hot-aggregate cache (300 s TTL), cron overlap locks. Redis is never a source of truth |
| CDN / static | Vercel CDN for hashed immutable assets; SW CacheFirst for the same (sync spec §8); fonts self-hosted via `next/font`; no runtime CSS-in-JS |

**Cache profiles** (registry owned by `03-backend-api.md` §4.1: the Next.js built-ins `minutes`/`hours`/`days`/`max` plus exactly two custom profiles declared once in `next.config.ts` — no others; every tag comes from the `cacheTagFor` grammar `{module}:{instituteId}` / `{module}:{instituteId}:{qualifier}`, institute id always the fixed second segment):

| Profile | stale / revalidate / expire | Used for | Tags | Invalidation |
|---|---|---|---|---|
| `reference` (custom) | 5 m / 1 h / 1 d | classes, sections, batches, subjects, fee structures, institute settings | `classes:{instituteId}`, `subjects:{instituteId}`, `fees:{instituteId}:structures`, `settings:{instituteId}` | `updateTag(tag)` in the module's Server Actions |
| `roster` (custom) | 1 m / 5 m / 1 h | students, teachers, fee ledgers | `students:{instituteId}`, `teachers:{instituteId}`, `fees:{instituteId}:ledger:{studentId}` | `updateTag` from actions; `revalidateTag(tag, 'max')` from sync apply |
| built-ins `minutes` / `hours` / `days` | Next.js defaults | dashboard widget aggregates (income, pending fees, attendance summary) — per-widget assignment in 07 §6.3 | per-widget tags owned by 07 §6.3 (e.g. `fees:{instituteId}:collections:{yyyy-mm}`, `attendance:{instituteId}:{yyyy-mm-dd}`) | `updateTag` from payment/expense/attendance actions; `revalidateTag(tag, 'max')` from sync apply and the `generate-monthly-dues` cron run |
| built-in `max` | `max` | login page, marketing shell | — | redeploy |

Sync endpoints and anything touching the outbox remain **uncached, dynamic Route Handlers** — no `'use cache'` in their import graph (sync spec §5).

**DB index review & EXPLAIN workflow.** `pg_stat_statements` (on by default in Supabase) reviewed monthly: top 10 by `total_exec_time` and by `mean_exec_time`; any query > 50 ms mean gets `EXPLAIN (ANALYZE, BUFFERS)` on a preview branch seeded to production-like volume (`prisma/seed/perf.ts` generates a 5,000-student institute); fixes land as classified migrations (§4.2, rule 7 for big tables). Every new list screen ships with its EXPLAIN output pasted in the PR description — reviewer checks for seq scans on tenant tables.

**k6 load-test targets** (weekly scheduled workflow against staging; release-blocking before each tier transition in §8):

| Scenario | Target |
|---|---|
| `POST /api/v1/sync/push`, 200-mutation batch | p95 < 1.5 s, error rate < 0.1% |
| `POST /api/v1/sync/pull`, 1,000-row page | p95 < 800 ms |
| Full bootstrap, 5,000-student institute (~20 pages) | < 60 s total |
| Dashboard RSC TTFB (warm cache) | p95 < 600 ms |
| `POST /api/v1/sync/push` carrying a single `fees.recordPayment` mutation (online outbox flush — outbox-only intent, no Server Action exists; 03 §1.1) | p95 < 400 ms |
| "Morning surge": 300 virtual devices push attendance + pull within 10 min | zero 5xx, pool utilization < 80% |

---

## 8. The scaling narrative: 50 → 500 → 5,000 → 50,000 students

**Load model first.** Students drive *row counts and SMS volume*; they barely drive request volume. Requests scale with **devices** (≈ 2–4 per institute: reception desk(s), admin, teachers' phones) because the sync loop — push-then-pull on events plus a 60 s online timer — is the dominant traffic class. Rules of thumb used below: ~25 attendance-exception rows per student·month (exception-based storage keeps this small), ~1.2 payments per student·month, ~4 SMS per student·month (due-date + overdue reminders, announcements), audit rows ≈ 3× business mutations.

### 8.1 Tier 1 — 50 students (1 institute, ~3 devices, pilot)

**What breaks first: nothing technical — the constraint is platform minimums.** Vercel Hobby allows too few cron jobs (and daily-only) for the twelve `/api/v1/cron/*` ticks of `09-notifications.md` §5.2's normative catalog (14 entries: 12 cron ticks — §5's `health-scan` among them — plus the 2 QStash-delivered `POST /api/v1/jobs/*` endpoints, `deliver-sms` and `ai-batch-poll`, which consume no cron slots), and money data without PITR is uncomfortable but survivable for a pilot (nightly dumps + the offline fleet's outbox provide de-facto recent-history recovery). **Decisions:** Vercel Pro and Supabase Pro from day one; PITR deferred to Tier 2; Sentry dev tier.

### 8.2 Tier 2 — 500 students (~5 institutes, ~15 devices)

**What breaks first: operational blast radius, not performance.** Real money across multiple tenants makes the missing PITR the top risk — enable it now. Second: SMS moves from negligible to a real invoice; sign the aggregator contract with committed rates and per-institute sender IDs. Third: support burden from held payments and conflicts begins — the §5 dashboard must exist by this tier, not later. Compute: Supabase Micro is still bored; Postgres at this tier is ~1–2 M rows/year.

### 8.3 Tier 3 — 5,000 students (~30–40 institutes, ~120–150 devices)

**What breaks first: the 08:00–09:00 sync surge saturates the server-side pool.** Every institute marks attendance and collects fees in the same local-time window (one country, one timezone — Asia/Karachi). Fixes, in order: (a) jitter the 60 s sync timer ±15 s and pause it when `document.visibilityState === 'hidden'` (Background Sync + on-focus sync already cover correctness — this can cut idle polling ~60%); (b) raise `default_pool_size` toward 40 and move to Small→Medium compute; (c) verify the per-institute `institute_sync_counters` row lock is *not* the bottleneck (it serializes per tenant, and tenants are independent — it will not be).

**Second: dashboard aggregates.** `SUM(amount_paisa)` over a year of `fee_payments` per render stops being free. Fix: the `monthly_finance_summaries` snapshots that `08-modules-finance-assessment.md` §2.2 already writes at monthly close (closed months are immutable), with the open month computed live; the widgets' built-in `minutes`/`hours` cacheLife profiles (07 §6.3) + Redis hot-aggregate cache absorb the rest.

**Third: Vercel invocation volume** from sync polling (~150 devices × school hours) lands around 2–4 M function invocations/month — fine on Pro usage pricing after fix (a), but now worth watching on the Vercel dashboard.

Also at this tier: `audit_logs` and `attendance_entries` pass ~10 M rows — apply §4.2 rule 7 (concurrent indexes) and declare monthly **partitioning** for `audit_logs` (retention by partition drop was already the ADR-6 plan).

### 8.4 Tier 4 — 50,000 students (~300 institutes, ~1,200 devices)

**What breaks first: mixed workload contention on one Postgres.** Reports/exports (long scans) now fight sync push/pull (short hot transactions) and dashboards. The fix sequence:

1. **Read replica** for `reports` + exports (`app_reports` role, 30 s timeout) — extraction seam 2 becomes physical before it becomes a service.
2. **Extract the notification dispatcher** (seam 1): at ~200 k SMS/month, provider throughput management, retry policy, and webhook ingestion justify a small worker service consuming the same QStash jobs — the contract is already the job payload.
3. **Extract the sync gateway** (seam 4) when sync exceeds ~70% of invocations or push apply p95 > 2 s sustained: the four Route Handlers + rebase handlers move to a dedicated service (e.g., Fly.io/Railway, persistent Postgres connections, no per-invocation pooling tax) in front of the *same* database. Clients never notice — the protocol is versioned HTTP.
4. **Compute**: Large primary + Large replica; `row_version` pull indexes stay healthy because UUIDv7 + `(institute_id, row_version)` keep writes right-leaning per tenant; if a single mega-institute's counter serialization ever measures hot, the sync spec's sanctioned evolution is per-table-group counter sharding.
5. **The largest tenant graduates** to its own database via ADR-2's `database_url` routing — a data move, not a redesign.

**Multi-tenant hardening at this tier (binding):**

- **RLS performance:** policies must use `institute_id = (SELECT current_setting('app.institute_id')::uuid)` — the scalar subquery form is evaluated once per statement as an InitPlan instead of per row; keep policies to that single predicate (role logic stays in the DAL). Verify with the perf seed at 10 M+ rows per table.
- **Noisy neighbor:** per-institute (not just per-device) sliding-window rate limits on sync and exports via `@upstash/ratelimit`; `statement_timeout` tiers by role (10 s app / 30 s reports); per-institute QStash queue keys so one institute's 20 k-message announcement cannot delay another's fee reminders; `application_name = inst:{id}` on connections so `pg_stat_activity` attributes load to tenants.

### 8.5 Estimated monthly cost by tier (USD, 2026 list prices — verify at contract time)

| Line item | 50 | 500 | 5,000 | 50,000 |
|---|---|---|---|---|
| Vercel (Pro + usage) | 20 | 20 | 70 | 350 |
| Supabase (plan + compute + PITR + storage) | 25 | 135 | 335 | 1,250 (Large ×2 + PITR + storage/egress) |
| Upstash Redis + QStash | 2 | 10 | 30 | 120 |
| Sentry | 0 (dev) | 26 | 26 | 80 |
| Axiom (log drain) + Better Stack (uptime) | 0 | 0 | 25 | 25 |
| SMS (pass-through to institutes) | 2 | 25 | 200 | 1,900 |
| Anthropic (AI paper generation) | 1 | 5 | 40 | 300 |
| Cloudflare R2 (backups) | 0 | 1 | 5 | 30 |
| **Total** | **≈ 50** | **≈ 220** | **≈ 730** | **≈ 4,050** |

SMS dominates at scale and is metered per institute from the notification log — it must be **billed through** to institutes, not absorbed; infrastructure proper stays near $2 k/month at 50 k students, i.e., ~$0.04/student·month.

### 8.6 Multi-branch academies (decision)

**A branch is a separate institute, grouped by `academy_groups` — not a sub-entity.** New platform tables: `academy_groups(id, name, owner_user_id)` and `institutes.academy_group_id uuid NULL`; the owner holds an `admin` membership in each branch institute, and a group-scoped, read-only consolidated dashboard (platform-adjacent surface) iterates the owner's memberships — every underlying query remains single-tenant-scoped, so no RLS or DAL change.

**Rationale.** Branches in this market *are* operationally independent: separate cash drawers and receipt books (`number_sequences` is per institute — exactly right per branch), separate staff, separate attendance registers, separate sync scopes. Modeling branch as a `branch_id` sub-entity would add a second scoping dimension to every table, index, sync bucket, RLS policy, and permission check — violating the "first column of every composite index is `institute_id`" convention or doubling it, and forcing the sync spec's scope computation to become two-dimensional. The only genuine cross-branch need is consolidated reporting, which read-side composition over memberships satisfies. **Rejected:** `branch_id` everywhere (invasive, permanent complexity for one report), and free-form multi-institute admin without `academy_groups` (loses the grouping needed for consolidated P&L and group-level billing).

### 8.7 Microservices extraction path

Consistent with `01-overview.md` §6 — first three seams, with the quantitative triggers this document owns:

| Order | Seam | Trigger (measured, not vibes) | What moves | Contract that survives |
|---|---|---|---|---|
| 1 | Notification dispatcher | > 200 k SMS/mo, or provider requires sustained throughput/connection SLAs, or delivery-webhook processing > 5% of invocations | QStash consumers, SMS/push drivers, webhook ingestion | the QStash job payload (Zod-versioned) |
| 2 | Report/PDF worker | export p95 > 30 s, or `maxDuration` ceilings hit, or report queries > 20% of primary DB load (move to replica first) | `/api/v1/exports/*` + report queries → service on the read replica | `reports` module is read-only by design |
| 3 | Sync ingestion gateway | sync > 70% of function invocations, or push apply p95 > 2 s sustained, or Vercel invocation cost > dedicated-host cost | four sync Route Handlers + rebase handlers + up-converters | the versioned sync HTTP protocol + `sync_*` tables |

Non-goal, restated as binding here as in the overview: `students`/`fees`/`attendance` are never split from each other — their transactional invariants (enrollment ↔ invoicing ↔ ledger ↔ receipt allocation) live in single-database transactions on purpose.

---

## Open questions

1. **PITR at Tier 1:** this doc defers the PITR add-on (~$100/mo) until Tier 2 to keep pilot cost near $50/mo, accepting RPO ≤ 24 h (nightly dumps) plus de-facto recovery from device outboxes. If the pilot institute runs real cash from day one, the owner may prefer paying for PITR immediately — owner call.
2. **Sentry Session Replay:** high diagnostic value for offline/sync bugs, but replays can capture CNIC/guardian-phone fields even with masking configured. Default here is **off**; enable only with field-level masking review and owner sign-off.
3. **Supabase preview-branch cost control:** hourly billing per active branch is fine at current PR volume; if PR count grows, adopt a label-gated policy (branches only for PRs touching `prisma/`) — needs a team-workflow decision.
4. **Vercel plan at Tier 4:** the $350/mo usage estimate may cross into Enterprise-negotiation territory depending on invocation pricing at the time; alternatively seam 3 (sync gateway extraction) removes the dominant cost driver first. Revisit at ~15 k students with real invoice data.
5. **Uptime-check vendor:** the log drain is **Axiom** per `03-backend-api.md` §3 (chosen over Better Stack); uptime checks run on Better Stack here, which means two observability vendors. If consolidation matters, or uptime moves to synthetic sync probes (e.g., Checkly), re-evaluate the uptime destination — low-stakes, swap-friendly. Axiom's own open point (in-region PII-adjacent retention, 03's open question 5) is owned by that doc.
