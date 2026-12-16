# 03 — Backend & API Architecture

**Status:** Accepted · **Date:** 2026-07-26 · **Depends on:** `00-foundations.md` (binding), `context/sync-decision.md` (binding for everything sync), `context/nextjs16-brief.md` (Next.js 16.2 idioms).

This document defines the server-side layering, the error/logging/caching/transaction machinery, and the complete API catalog. It does not redefine anything owned by the foundations ADRs or the sync spec; where those documents own a mechanism (business-number allocation, `version` semantics, outbox replay, push/pull protocol), this document references it and specifies only the surrounding backend plumbing.

---

## 1. Layering

### 1.1 Three entry surfaces, one service core

Every request enters through exactly one of three surfaces, and all three converge on the same service layer:

| Surface | Used for | Why this surface |
|---|---|---|
| **Server Actions** (`src/features/<module>/actions.ts`, `'use server'`) | Every **online-only** mutation initiated from the app UI (publish results, void a payment, approve a voucher, edit fee structures…). Offline-capable mutations (record payment, mark attendance, enter marks, admit/update students, create vouchers) **never** use this surface — even when online they enqueue to the client outbox and arrive via `/api/v1/sync/push` (single write path, sync spec §5.2) | Progressive enhancement, typed end-to-end with the form, `updateTag` read-your-own-writes, no hand-written fetch layer. Each action performs its own authz — actions are publicly reachable POST endpoints (Next 16 auth guidance). |
| **RSC reads via DAL** (`src/features/<module>/queries.ts` → `src/server/dal/`) | Every list/detail/report read rendered by a Server Component | No HTTP hop, session verified in the DAL, composable with `'use cache'`. List/detail reads are **not** HTTP endpoints in this system. |
| **Route Handlers** (`src/app/api/v1/**/route.ts`) | The sync protocol, webhooks, scheduled-job entry points, file exports/PDFs, streaming AI generation, and small polled JSON reads (dashboard widgets, notification bell) | These are plain-HTTP by nature: the sync client runs in a service-worker context with a JWT header (no cookies), webhooks come from third parties, scheduled ticks come from Vercel Cron (`GET /api/v1/cron/*`, `CRON_SECRET` bearer) and queued work from QStash (signed POSTs to `/api/v1/jobs/*`) per 09 §5's hybrid, exports must return `application/pdf`/`text/csv` bodies, and React Query polling needs a GET URL — none of which a Server Action can serve. |

**Rejected:** a general REST CRUD API mirroring every module. It would duplicate the Zod schemas, the authz checks, and the service calls that Server Actions already provide, for no consumer — the offline client talks the semantic-mutation sync protocol, not REST. If a public API is ever needed, it becomes new Route Handlers over the *same services* (see §10.8 on versioning).

### 1.2 Layer responsibilities

```mermaid
flowchart TD
    UI["Client UI / forms (online-only intents)"] -->|POST| SA["Server Actions\nfeatures/&lt;m&gt;/actions.ts"]
    RSC[Server Components] --> Q["queries.ts → src/server/dal/"]
    SW["Sync client (outbox — all offline-capable intents,\neven when online)"] -->|"JWT, POST"| SYNC["/api/v1/sync/* Route Handlers"]
    EXT["Vercel Cron / QStash / SMS provider / browser (exports, polls)"] --> RH["/api/v1/{cron,jobs,webhooks,exports,dashboard}/*"]

    SA --> SVC["Services\nsrc/server/services/*.service.ts\n(transactions, invariants, audit, outbox)"]
    SYNC --> H["Sync rebase handlers\nsrc/server/services/sync/handlers/"]
    H --> SVC
    RH --> SVC
    Q --> DALQ["DAL read modules\nsrc/server/dal/ (queries, may join freely)"]
    SVC --> REPO["Repositories\nsrc/server/repositories/ (write path, per aggregate)"]
    REPO --> PRISMA["Prisma client + tenant extension + RLS GUC\nsrc/server/db/"]
    DALQ --> PRISMA
```

- **Actions/handlers are thin adapters.** They do: Zod parse → session + permission check → build `TenantContext` → call one service method → map result to the surface's contract (union for actions, envelope for handlers). No business logic, no Prisma.
- **Services** (`src/server/services/`) are the only owners of business invariants and the only layer allowed to open transactions. A service method does, inside one transaction: domain checks → repository writes → `number_sequences` allocation where applicable → `institute_sync_counters` bump (sync spec §3.1) → `audit_logs` insert → notification-outbox insert. Signature convention:

  ```ts
  // src/server/services/fees.service.ts
  recordPayment(ctx: TenantContext, cmd: RecordPaymentCommand): Promise<Result<PaymentReceipt>>

  // src/server/context.ts
  type TenantContext = {
    instituteId: string; userId: string; role: Role;
    onBehalfOf?: string;                 // impersonation (ADR-2)
    requestId: string;
    source: 'online' | 'sync';           // audit_logs.source
    hlc?: string; deviceId?: string;     // present only when source = 'sync'
  }
  ```

- **Repositories** (`src/server/repositories/`) wrap Prisma per aggregate (`fee-payment.repository.ts`, `student.repository.ts`, …). They accept a `Prisma.TransactionClient` (never create one), and they are the only write path to the database. The Prisma client extension (ADR-2) injects `institute_id` filtering and the soft-delete default filter, so a repository cannot ship a tenant-unscoped query.
- **Read/write split (CQRS-lite).** Writes go through repositories shaped by aggregates; **reads** go through DAL query modules (`src/server/dal/students.ts`, `src/server/dal/reports/`) that may join across modules and may use typed `$queryRaw` for aggregates (dashboard, P&L, defaulters). Forcing report reads through per-aggregate repositories would either bloat repositories with report-shaped methods or push joins into services; a dedicated read layer keeps both clean. DAL reads run under the same tenant context and RLS GUC.

### 1.3 One domain logic, two mutation paths (online + sync replay)

Per the sync spec (§5), offline-capable mutations replay through named rebase handlers in `src/server/services/sync/handlers/` (e.g. `fees.recordPayment.ts`, `attendance.markSheet.ts`, `master.update.ts`). **Binding rule:** a rebase handler is an adapter with exactly the same shape as a Server Action — dedupe by `(deviceId, mutationId)` → re-verify authz against *current* permissions → optional `opSchema` up-convert (sync spec §8) → call a service method in `src/server/services/` exactly as a Server Action would, with `ctx.source = 'sync'` and the mutation's HLC. Offline-capable intents have **no online Server Action at all** (sync spec §5.2 single write path) — the rebase handler is their only adapter; online-only intents have only an action. Either way, the service is the single place where receipt numbers are allocated, invoices settled, `row_version` bumped, audit rows written. This is what makes "online Server Actions and sync appliers funnel through the same services layer, so *every* write bumps `row_version`" (sync spec §3.1) true by construction rather than by discipline.

Two service-level behaviors branch on `ctx.source`, and only these:
1. **Conflict policy hooks** — field-level LWW / union-merge / held-payment checks (sync spec §6) run only for `source: 'sync'`; online writes use plain optimistic `version` checks and fail fast with a domain error.
2. **Cache invalidation** — actions call `updateTag(tag)`; the sync push handler calls `revalidateTag(tag, 'max')` after commit (`updateTag` is Server-Action-only in Next 16).

### 1.4 Validation layer

Zod at every boundary (ADR-9), with these mechanics:

- **Schemas live in `src/features/<module>/schemas.ts`** and are imported by: client forms (react-hook-form `zodResolver`), the Server Action (server re-parse — the contract), the sync rebase handler for that mutation type (the `args` payload is parsed with the *same* schema, versioned by `opSchema`), and any Route Handler that accepts the shape.
- **Coercion policy:** HTTP query params parse through `z.coerce.*`; JSON bodies never coerce. Money fields are `z.number().int().nonnegative()` paisa at the boundary and converted to `BigInt` inside services (ADR-7). Dates that are civil dates (`attendance_date`, `due_date`, `dob`) are `z.string().date()` (`YYYY-MM-DD`), never `Date` objects, end to end.
- **Environment** is parsed once at boot in `src/lib/env.ts` (`z.object({...}).parse(process.env)`), fail-fast; server-only secrets live in a `server-only`-guarded sub-export.
- **AI output** (paper generation) is parsed with a strict Zod schema; failures are `QBK_AI_OUTPUT_INVALID` and never persist (doc 10 §5 owns the repair-retry/fallback ladder); validated output is persisted transactionally as a draft for teacher review (doc 10 §3).
- Route Handler plumbing is standardized by one wrapper so no handler hand-rolls parse/auth/limit/error mapping:

  ```ts
  // src/server/http/create-route.ts
  createRoute({
    auth: 'session' | 'device-jwt' | 'cron-secret' | 'qstash-signature' | 'webhook:sms' | 'public',
    permission?: Permission,          // e.g. 'reports:read'
    rateLimit?: RateLimitPolicyKey,   // §6
    body?: ZodSchema, query?: ZodSchema,
  }, handler): RouteHandler
  ```

---

## 2. Error handling

### 2.1 Taxonomy

Every thrown domain error is an `AppError` subclass from `src/lib/errors.ts` (isomorphic — the offline outbox needs the same taxonomy to classify replay results):

```ts
class AppError extends Error {
  readonly code: ErrorCode;          // ADR-4 format: <PREFIX>_<REASON>
  readonly httpStatus: number;
  readonly retryable: boolean;       // drives offline outbox + React Query retry
  readonly details?: unknown;        // Zod issues for VAL_*, expected watermark for SYNC_SEQUENCE_GAP, …
}
```

| Class | Example codes | HTTP | Retryable (outbox/client) |
|---|---|---|---|
| Validation | `VAL_SCHEMA`, `VAL_FILE_TYPE` | 400 | No — terminal, dead-letter |
| Unauthenticated | `AUTH_UNAUTHENTICATED`, `AUTH_TOKEN_EXPIRED` | 401 | After re-login only |
| Forbidden | `PERM_FORBIDDEN` | 403 | No |
| Tenant | `TENANT_NOT_FOUND`, `TENANT_SUSPENDED` | 403 | No |
| Not found | `STU_NOT_FOUND`, `FEE_INVOICE_NOT_FOUND` | 404 | No |
| Domain conflict | `FEE_RECEIPT_ALREADY_VOIDED`, `CLS_CAPACITY_EXCEEDED`, `MRK_RESULTS_PUBLISHED` | 409 | No |
| Sync protocol | `SYNC_SEQUENCE_GAP` 409, `SYNC_DEVICE_REVOKED` 401, `SYNC_UPGRADE_REQUIRED` 426, `SYNC_SUPERSEDED` 422, `SYNC_CLOCK_SKEW` 400 | per sync spec | Per sync spec §5/§9 |
| Rate | `RATE_LIMITED` | 429 + `Retry-After` | Yes |
| Internal/transient | `INT_UNEXPECTED`, `INT_DB_UNAVAILABLE`, `INT_SERIALIZATION_RETRY_EXHAUSTED` | 500/503 | Yes |

### 2.2 Surface mapping

- **Route Handlers** return the ADR-9 envelope: `{ "error": { "code", "message", "details", "requestId" } }` with `AppError.httpStatus`. The `createRoute` wrapper is the single `try/catch`; unexpected exceptions become `INT_UNEXPECTED` with the stack logged (never serialized to the client) and Sentry capture.
- **Server Actions** never throw across the wire: the `defineAction` wrapper (`src/server/http/define-action.ts`) catches and returns `{ ok: false, error: ErrorEnvelope }`; success is `{ ok: true, data }`. `useActionState`/React Query and the offline outbox consume the same union.
- **RSC render path:** DAL functions throw `AppError`; the thin `queries.ts` guard converts exactly two classes into Next 16 auth interrupts — `AUTH_*` → `unauthorized()`, `PERM_*` → `forbidden()` (rendered by root `unauthorized.tsx` / `forbidden.tsx`, `experimental.authInterrupts: true`). All other thrown errors surface to the segment `error.tsx` boundary. We deliberately do **not** call `forbidden()` inside the DAL itself: the same DAL runs under Route Handlers and sync appliers, where auth interrupts are meaningless — the DAL stays surface-agnostic and throws typed errors; each surface adapter owns the translation.
- **Prisma error translation** happens in one place (`src/server/db/translate-error.ts`): `P2002` → the module's `*_DUPLICATE_*` code, `P2025` → `*_NOT_FOUND`, serialization failure `40001`/`P2034` → retried by the transaction helper (§5), then `INT_SERIALIZATION_RETRY_EXHAUSTED`. Raw Prisma errors never cross the service boundary.

---

## 3. Logging & observability

- **Logger:** `pino` (JSON to stdout; `pino-pretty` in dev only), created in `src/server/observability/logger.ts` (`import 'server-only'`). Vercel captures stdout; a **Log Drain to Axiom** gives retention + querying (chosen over Better Stack for the generous free tier and native Vercel integration; revisit at scale).
- **Request context:** `AsyncLocalStorage` in `src/server/observability/request-context.ts` carries `{ requestId, userId, instituteId, surface, name }`. `requestId` is minted in `proxy.ts` (header `x-request-id`, format `req_<uuidv7>`), read by the wrappers, attached to every log line, every error envelope, and `audit_logs.request_id` (ADR-6). Child loggers are derived per request — no manual field threading.
- **What is logged:** wrapper-level access lines (surface, name, status/code, duration ms), all `warn`+ domain outcomes (held payments, conflict archivals, dead-letters), auth events, scheduled-job run summaries (counts, duration). `audit_logs` is the compliance record and lives in Postgres (ADR-6); pino is operational telemetry — the two are not merged.
- **Redaction (binding):** pino `redact` paths cover `authorization` headers, cookies, passwords/tokens, and PII this market is sensitive about — `*.cnic`, `*.bForm`, `*.phone`, `*.phones[*]`, guardian contact fields, and full sync mutation `args` (log `type`, `mutationId`, `entityIds`, sizes — not payloads).
- **Slow queries:** a Prisma client extension (`$extends` around `$allOperations`) times every operation: `> 200 ms` → `warn` with model/operation/duration (never argument values), `> 1000 ms` → `error`. Supabase `log_min_duration_statement = 500ms` is the database-side backstop; `pg_stat_statements` reviewed at each phase gate.
- **Tracing/errors:** `instrumentation.ts` with `@vercel/otel` for OpenTelemetry traces; `@sentry/nextjs` for exception capture on all three surfaces, tagged with `requestId` and `instituteId`. Post-response work (metrics flush, non-critical notification nudges) uses `after()` so it never adds user latency.

---

## 4. Caching strategy

Three cache tiers, each with a distinct job. Client-side Dexie/React Query caching is owned by the offline and frontend docs; this section is the server render cache and Redis.

### 4.1 `'use cache'` conventions

- Cached read functions live in the DAL, carry `'use cache'` at function level, and **never touch `cookies()`/`headers()`/session** — the calling `queries.ts` resolves the session first and passes `instituteId` (and scope args like `teacherId`) as parameters, which become part of the cache key (Next 16 rule).
- Route Handlers are never cached: `'use cache'` cannot appear in a handler body, and the sync/exports/jobs/webhooks handlers are intentionally dynamic. The polled `GET /api/v1/dashboard/*` handlers delegate to the same `'use cache'` DAL helpers the RSC widgets use (06 §2.2) — the caching lives in the helper, never in the handler.
- **Tag grammar (binding, single registry):** every tag comes from the `cacheTagFor` helper (`src/lib/cache-tags.ts`, 07 §0) — `{module}:{instituteId}` for a module's collection scope, `{module}:{instituteId}:{qualifier}` for narrower scopes (entity ids, periods, report keys), where `{module}` is an ADR-10 key plus the sanctioned extras `settings` (institute settings) and `platform:{resource}` (super-admin data, no tenant id). The institute id sits in the **fixed second segment** of every tenant tag — cross-tenant invalidation is impossible by construction. No document may mint tags outside this grammar; 01/06/08/10/11 use it verbatim (their earlier variants were amended to it in this change set — Open Questions #8).
- **Invalidation:** Server Actions call `updateTag(tag)` (immediate read-your-own-writes). The sync push handler and scheduled jobs call `revalidateTag(tag, 'max')` (stale-while-revalidate) after commit — correct semantics for changes the current viewer didn't just make.
- **`cacheLife` profile registry (binding):** the Next.js built-ins `minutes` / `hours` / `days` / `max` (used by the 07 §6.3 dashboard widgets and 08 §7.2 report aggregates) plus exactly two custom profiles declared once in `next.config.ts` — no other custom profiles may be declared anywhere:

  ```ts
  cacheLife: {
    reference: { stale: 300, revalidate: 3600, expire: 86400 },   // classes, subjects, settings
    roster:    { stale: 60,  revalidate: 300,  expire: 3600 },    // students, teachers, ledgers
  }
  ```

### 4.2 Cache tag catalog

| Resource (DAL read) | Tag(s) | `cacheLife` | Invalidated by |
|---|---|---|---|
| Institute settings | `settings:{id}` | `reference` | settings action |
| Classes/sections/batches | `classes:{id}` | `reference` | structure `master.create`/`master.update` sync apply; delete actions |
| Subjects + schedules | `subjects:{id}` | `reference` | subjects sync apply; schedule/delete actions |
| Student list/detail | `students:{id}`, `students:{id}:{studentId}` | `roster` | admission/profile-edit sync apply; enrollment/status actions |
| Teacher list/detail | `teachers:{id}`, `teachers:{id}:{teacherId}` | `reference` | teachers actions; sync apply |
| Fee structures | `fees:{id}:structures` | `reference` | structure actions (online-only per sync spec) |
| Student fee ledger | `fees:{id}:ledger:{studentId}` | `roster` | recordPayment sync apply; void/discount/invoice-gen |
| Attendance month view | `attendance:{id}:{yyyy-mm}` | `roster` | markSheet sync apply; correct actions |
| Announcements | `announcements:{id}` | `roster` | announcement actions; publisher job (`revalidateTag`) |
| Question bank | `question-bank:{id}` | `roster` | question actions; AI draft approvals (doc 10 §7) |
| Saved papers | `question-bank:{id}:papers:{paperId}` | `max` (immutable once saved) | never (new paper = new id) |
| Test sessions | `test-sessions:{id}` | `roster` | session actions; sync apply |
| Results (published) | `marks:{id}:results:{sessionId}` | `roster` | marks-entry sync apply; publish action |
| Dashboard widgets | per-widget tags owned by 07 §6.3 (e.g. `fees:{id}:collections:{yyyy-mm}`, `attendance:{id}:{yyyy-mm-dd}`) | built-ins per widget (`minutes`/`hours`/`days`) | source-module writes (`updateTag` from actions, `revalidateTag` from sync apply/jobs) |
| Report aggregates (semi-static) | `reports:{id}:{key}` (e.g. `reports:{id}:pl`) | `hours` (08 §7.2 strategy C); closed months read `monthly_finance_summaries` snapshots (strategy S) | monthly-close job (`revalidateTag(tag, 'max')`) |
| Export file responses | never cached (dynamic Route Handlers) | — | — |

### 4.3 Redis (Upstash) usage inventory

Dashboard aggregates are **not** a Redis concern. Each widget (monthly income/expense, pending fees, collection/expense series, attendance summary…) is a `'use cache'` DAL function, tagged and profiled per-widget as owned by 07 §6.2–6.3, invalidated by its source module's writes (`updateTag` from actions, `revalidateTag(tag, 'max')` from sync apply) — one caching model for every server read. The Class-C hybrid widgets additionally poll `GET /api/v1/dashboard/{widget}` (§10.2), whose handler delegates to the *same* cached helper, so ten receptionist dashboards polling every 60 s hit the cache, not Postgres; every widget payload carries `asOf` so the UI shows a freshness stamp (matching the offline "as of last sync" badge convention).

Redis therefore holds only coordination state, never rendered data: rate-limit state (§6), the idempotency replay cache (§7.3), the per-device sync push lock (sync spec §5), and scheduled-job overlap locks (09 §5). Redis is never a system of record — flushing it loses nothing but warmth. If dashboard aggregation ever outgrows `'use cache'` (a Tier-3 concern, 11 §8), the sanctioned evolution is monthly rollup tables maintained by the services layer — a scaling decision to be taken there, not a second render cache today.

---

## 5. Transactions

Rules (binding):

1. **Only services open transactions.** Repositories and DAL modules accept `Prisma.TransactionClient`; adapters (actions/handlers) never see one.
2. Every tenant transaction runs through `withTenantTx(ctx, fn)` (`src/server/db/tenant-tx.ts`): interactive `$transaction` with `{ maxWait: 5_000, timeout: 15_000 }`, first statement `SET LOCAL app.institute_id = ctx.instituteId` (RLS GUC, ADR-2; `SET LOCAL app.role` for the platform DAL).
3. **Isolation:** default `ReadCommitted`. Money paths — `fees.recordPayment`, `fees.voidPayment`, `expenses.createVoucher`, held-payment resolution — run `Serializable` (sync spec §5) **whichever adapter invokes them**: sync replay for the offline-capable ops (`fees.recordPayment`, `expenses.createVoucher`), Server Actions for voids and held-resolution — one service code path, per §1.3. `40001`/`P2034` serialization failures retry up to 3 times with jitter inside `withTenantTx`, then surface `INT_SERIALIZATION_RETRY_EXHAUSTED`. READ-ONLY tenant transactions (dashboard widget reads) additionally get ONE jittered retry on `P2028` (transaction-start starvation) via `withTenantReadTransaction` — tail insurance behind the pool sizing in 11 §3, safe only because those transactions write nothing; money writes NEVER route through it.
4. **Same-transaction invariants:** business-number allocation (`number_sequences` `UPDATE … RETURNING`, ADR-3), `institute_sync_counters` bump (sync spec §3.1), `audit_logs` insert (ADR-6), and the notification outbox insert (below) all commit atomically with the domain write. If any fails, everything rolls back — no receipt number without a payment, no SMS for a rolled-back payment.
5. **No external I/O inside a transaction.** No SMS provider calls, no Redis, no Supabase Storage, no fetch. Side effects are either post-commit `after()` work (cache tag revalidation, outbox-drain nudge) or outbox-driven.
6. **Transactional outbox (binding rule; pipeline owned by the notifications doc, 09 §3):** any service that must notify (payment receipt SMS, fee reminder scheduling, announcement fan-out) calls `emitEvent(tx, …)` — the only writer of `outbox_events` (schema owned by 09 §2.2: `event_type`, `entity_type`/`entity_id`, `payload jsonb`, `dedupe_key`, `status pending|processing|processed|dead`, `attempts`, `next_attempt_at`) — **in the same transaction** as the domain write. The notifications dispatcher (the `dispatch-outbox` cron tick, `GET /api/v1/cron/dispatch-outbox`, minutely per 09 §5.2) drains it with `SELECT … FOR UPDATE SKIP LOCKED`; `after()` may nudge an immediate drain for latency, but correctness never depends on the nudge. This is the transactional-outbox guarantee: committed work always eventually notifies; rolled-back work never does.
7. Transactions stay short: reads needed only for display happen outside; sync pull reads never open write transactions; batch mutations (paper save with N questions) are one transaction but bounded by the sync batch caps philosophy (≤ a few hundred rows).

---

## 6. Rate limiting

`@upstash/ratelimit` (sliding window) invoked inside the `createRoute` / `defineAction` wrappers — not in `proxy.ts`, because meaningful keys need identity (user/device/institute), which only the wrapper has after session verification. `proxy.ts` stays optimistic-redirect-only per foundations. On limit: `429` + `RATE_LIMITED` envelope + `Retry-After` header; the offline outbox and React Query both treat `RATE_` as retryable (ADR-9).

| Surface | Key | Budget | Rationale |
|---|---|---|---|
| `POST /api/v1/sync/push` | device | 30/min | Batches ≤ 200 mutations; 30 batches/min is far beyond honest use |
| `POST /api/v1/sync/pull` | device | 60/min | 60 s timer + event-driven syncs |
| `POST /api/v1/sync/bootstrap` | device | 6/10 min | Chunked snapshot; abuse = table scans |
| `POST /api/v1/sync/register-device` | user | 5/hour | Device churn is rare; throttles enumeration |
| Login (auth action) | IP **and** identifier | 10/15 min each | Credential stuffing |
| `POST /api/v1/auth/token` | session | 10/min | Device-JWT mint for the sync client (04 §1.6) |
| `GET /api/v1/exports/*` | user | 10/min | PDFs/Excel are CPU-heavy |
| `POST /api/v1/ai/generations` | user 5/min; institute 30/h | LLM cost containment (limits owned by doc 10 §7) |
| `GET /api/v1/dashboard/*`, `GET /api/v1/notifications` | user | 60/min | 60 s React Query polls + focus refetches; served from `'use cache'` helpers / cheap indexed reads |
| `POST /api/v1/webhooks/sms/[provider]` | provider token | 600/min | DLR bursts after bulk sends |
| Any Server Action (backstop) | user | 240/min | Abuse ceiling; honest use never hits it |
| `/api/v1/cron/*` | — (`CRON_SECRET` bearer auth) | n/a | Trusted Vercel Cron ticks (09 §5.1); the `job_runs` gate stops double-runs |
| `/api/v1/jobs/*` | — (QStash `Upstash-Signature` auth) | n/a | Trusted work queue; QStash flow control caps parallelism (09 §8) |

---

## 7. Idempotency

Five regimes, matched to the writer:

1. **Sync push (all offline-capable mutations — including every money-collection write)** — owned entirely by the sync spec: idempotency key is `(deviceId, mutationId)`; replays return the stored result verbatim (same receipt number), gaps yield `409 SYNC_SEQUENCE_GAP`. `args.paymentId`/`voucherId` (client UUIDv7 PKs, ADR-3) are the secondary uniqueness guards the sync spec mandates. Because `fees.recordPayment` and `expenses.createVoucher` travel this path even when the device is online (§1.1, sync spec §5.2), this regime — not a Server-Action one — is what makes payment collection exactly-once. This document adds nothing and no HTTP `Idempotency-Key` header is used on sync routes — the mutation log *is* the idempotency store.
2. **Online-only money mutations (Server Actions: voids, held-payment resolution, salary vouchers)** — the client generates the row's UUIDv7 PK before submit (ADR-3), so a double-click or network retry re-sends the same id. The service treats a PK/unique collision on that id as a replay: it loads the existing row and returns the original success result instead of erroring. Secondary guards: the already-voided/already-resolved checks inside the `Serializable` transaction. Exactly-once *effects* with no extra table.
3. **Non-sync POST Route Handlers with side effects** (today: `POST /api/v1/ai/generations`, doc 10 §7; tomorrow: any public API) — optional `Idempotency-Key: <uuid>` header, implemented in `src/server/http/idempotency.ts` over Redis: `SET idem:{instituteId}:{userId}:{key} inflight NX PX 60000`; on completion the serialized response envelope replaces the marker with TTL 24 h. Replay returns the stored envelope with `Idempotency-Replayed: true`; a concurrent duplicate while `inflight` gets `409 RATE_IDEMPOTENCY_IN_FLIGHT`.
4. **Webhooks** — natural-key dedupe: unique index on the provider message id in the SMS delivery log; duplicate deliveries are acknowledged `200` without effect.
5. **Scheduled jobs** — at-least-once execution (cron re-ticks through the `job_runs` gate on `/cron/*`; QStash retries on `/jobs/*`) × idempotent effects: each job derives its work list from DB state (`WHERE status='pending' AND next_attempt_at <= now()`, `FOR UPDATE SKIP LOCKED`) and gates on `job_runs` (`INSERT … ON CONFLICT DO NOTHING` on `(job_key, institute_id, period_key)`, 09 §5.1), so overlapping or repeated invocations converge.

---

## 8. File uploads (Supabase Storage)

Uploads are online-only (sync spec §10). Files never pass through the Next.js server — direct-to-storage with signed URLs keeps Vercel functions out of the byte path (rejected: multipart through Server Actions — `experimental.serverActions.bodySizeLimit` and function memory/duration would couple to file size for zero benefit).

### 8.1 Buckets

| Bucket | Visibility | Max size | Allowed types | Used by |
|---|---|---|---|---|
| `student-documents` | private | 5 MB | jpeg, png, webp, pdf | B-Form/CNIC scans, photos, admission docs |
| `teacher-documents` | private | 5 MB | jpeg, png, webp, pdf | qualifications, contracts, CNIC |
| `expense-attachments` | private | 5 MB | jpeg, png, webp, pdf | vouchers, invoices/bills |
| `question-assets` | private | 2 MB | jpeg, png, webp, svg | diagrams in questions/papers |
| `institute-assets` | **public, read-only** | 1 MB | png, webp, svg | logos/letterheads (rendered on receipts, report cards, papers; non-sensitive, CDN-cacheable) |

Object path convention: `{instituteId}/{entityType}/{entityId}/{uuidv7}.{ext}` — the leading `instituteId` segment lets Storage RLS policies scope access per tenant, mirroring the database.

### 8.2 Flow

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Server Action (requestUpload)
  participant S as Supabase Storage
  participant B as Server Action (confirmUpload)
  C->>A: filename, size, mime, entity ref
  A->>A: authz + Zod (mime/size whitelist per bucket)
  A->>S: createSignedUploadUrl (TTL 120 s)
  A-->>C: uploadUrl + attachments row (status='pending')
  C->>S: PUT bytes directly
  C->>B: confirm(attachmentId)
  B->>S: HEAD object — exists, size ≤ declared, content-type matches
  B->>B: attachments.status='ready' + audit log
```

- The `attachments` table (`id, institute_id, bucket, path, entity_type, entity_id, filename, mime, size_bytes, status pending|ready, created_by, …`) is the single metadata registry; feature tables reference `attachment_id`, never raw paths.
- **Validation:** extension/MIME whitelist and size cap at `requestUpload` (Zod) *and* enforced by per-bucket Supabase config; `confirmUpload` verifies the stored object's metadata — a client that uploads something other than it declared never reaches `ready`. `image/svg+xml` is allowed only in `question-assets`/`institute-assets` and always served with `Content-Disposition: attachment` or rendered via `next/image` (never inlined into app HTML) to neutralize scriptable SVGs.
- **Orphan cleanup:** the `cleanup-uploads` job (`GET /api/v1/cron/cleanup-uploads`, a daily Vercel Cron tick per §10.4 / 09 §5.2) deletes `pending` rows + objects older than 24 h.
- **Serving:** private files via short-lived signed URLs (10 min) minted in DAL reads after permission checks; images render through `next/image` with `images.remotePatterns` pinned to the Supabase project host (`qualities: [75]` default is fine; `minimumCacheTTL` default 4 h acceptable since signed URLs vary). Client-side downscale to ≤ 1280 px before upload for photos — kind to 2G links.

---

## 9. PDF generation

PDFs are required for fee receipts, question papers (+ answer keys), report cards, and report exports — all online-only (sync spec §10). Offline provisional receipts are printed via print-CSS (`window.print()`), no PDF engine on the client.

### 9.1 Comparison

| Criterion | `@react-pdf/renderer` | Playwright + `@sparticuz/chromium` | `pdfmake` |
|---|---|---|---|
| Vercel serverless fit | Excellent — pure JS, ~2 MB, no binary | Poor-to-workable — ~50 MB brotli’d binary, 1–3 s cold starts, high memory, function-size budget pressure | Excellent — pure JS, small |
| Layout model | React components + flexbox subset | Full HTML/CSS (best fidelity, print CSS) | Imperative JSON doc-definition trees |
| Team stack fit | High — same React/TSX idioms, shared formatting utils (`lib/money.ts`) | Medium — separate HTML templates, but reuses web CSS | Low — a third layout language, poor composability as templates grow |
| Complex scripts (Urdu names/labels) | fontkit shaping; Nastaliq (Noto Nastaliq Urdu) usable but must be verified | Best-in-class (Chromium text stack) | Same fontkit ceiling as react-pdf, worse ergonomics |
| Tables (report cards, ledgers) | Good (explicit components) | Best (CSS tables) | Adequate |
| Streaming | `renderToStream` → Response body | Buffer per page render | Buffer |
| Maintenance risk | Active, widely used | Chromium version treadmill on serverless | Active but stagnant API |

### 9.2 Decision

**`@react-pdf/renderer` is the single PDF engine**, invoked only inside Route Handlers under `/api/v1/exports/`, with templates as server-only React components in `src/server/pdf/templates/` (`receipt.tsx` — 80 mm thermal + A5 variants, `report-card.tsx`, `paper.tsx`, `report.tsx`) and font/asset registration in `src/server/pdf/engine.ts`. `renderToStream` pipes straight into the `Response`, so multi-page papers don't buffer in memory.

**Why:** cold-start latency and function-size budgets on Vercel are the gating constraint — a receptionist prints a receipt seconds after taking cash, and a 1–3 s Chromium cold start plus a 50 MB layer on the hot path is the wrong trade. React templates reuse the exact formatting code (`lib/money.ts`, date helpers) and component discipline the rest of the codebase uses. **pdfmake rejected:** same text-shaping ceiling as react-pdf with a worse authoring model and no code sharing. **Playwright rejected as default, retained as named escape hatch:** if the CI golden-sample test for Urdu Nastaliq rendering (Noto Nastaliq Urdu subset embedded via fontkit) fails visual review, the affected templates (likely report cards with Urdu remarks) move to a single dedicated route using `playwright-core` + `@sparticuz/chromium`, isolated so only that route pays the cold start. This is a template swap, not an architecture change.

Excel/CSV exports use `exceljs` (streaming workbook writer) and hand-rolled CSV streaming respectively — no PDF engine involvement.

---

## 10. The API catalog

### 10.1 Conventions (binding)

- **Reads are RSC + DAL (online-only screens) or Dexie (offline-capable screens), not HTTP.** Per-module tables below list three entry kinds. **SA** — Server Actions, the *online-only* mutation surface (`src/features/<module>/actions.ts`, transported as POST by Next.js). **OB** — outbox mutations: offline-capable intents that enqueue to the client Dexie outbox *even when online* (single write path, sync spec §5.2) and replay through `/api/v1/sync/push` into the named rebase handler — an offline-capable intent has **no** Server Action at all (05 §5.2's rejected dual path). **RH** — the exceptional HTTP endpoints. Which intents are OB vs SA per module is fixed by 06 §2.1's screen classes and the module docs (07/08).
- **Envelope:** RH success `{ data, meta? }`; RH error per ADR-9. SA returns `{ ok: true, data } | { ok: false, error }`.
- **Pagination:** keyset/cursor only, no offsets. `?cursor=<base64url([sortValue, id])>&limit=` (default 25, max 100), response `meta: { nextCursor, hasMore }`. Exact totals only where a report computes them; list screens use `hasMore` infinite scroll.
- **Filtering:** flat, Zod-whitelisted query params (`?status=active&classId=…&batchId=…&q=`); `q` is the free-text search param.
- **Sorting:** `?sort=-created_at,name` — leading `-` = desc, whitelist per endpoint, always tie-broken by `id`.
- **Auth:** SAs + exports use the Auth.js session (cookie); sync routes use the JWT `Authorization` header (sync spec §5, minted via `POST /api/v1/auth/token`); scheduled ticks on `/api/v1/cron/*` verify the `CRON_SECRET` bearer and QStash-delivered work on `/api/v1/jobs/*` verifies the `Upstash-Signature` (09 §5; a documented `JOBS_DEV_SECRET` bearer exists for dev/break-glass on `/jobs/*` only); webhooks use provider signature/token. Every row lists the required permission (ADR-5 catalog); `(own)` = DAL-scoped via `teacher_assignments`.
- Common errors `AUTH_UNAUTHENTICATED` (401), `PERM_FORBIDDEN` (403), `VAL_SCHEMA` (400), `RATE_LIMITED` (429) apply to **every** row and are not repeated below.

### 10.2 Module catalog

**classes** — reads: DAL (`classes:{id}`) on online-only screens, Dexie on offline-capable ones (06 §2.1); structure creates/edits are offline-capable (sync spec cat. M)

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| OB `master.create` / `master.update` (`batches` — "academic session" ≡ batch, one table per 07 §1.1) | `classes:create/update` | label (e.g. "2026-27"), start/end dates | batch | `CLS_DUPLICATE_NAME`, `CLS_SESSION_OVERLAP` |
| OB `master.create` / `master.update` (`classes`) | `classes:create/update` | name, level | class | `CLS_DUPLICATE_NAME` |
| OB `master.create` / `master.update` (`sections`) | `classes:create/update` | name, capacity | section | `CLS_DUPLICATE_NAME`, `CLS_CAPACITY_BELOW_ENROLLMENT` |
| SA `deleteClass` / `deleteSection` (online-only soft delete, 07 §1.2) | `classes:delete` | id | — | `CLS_HAS_ENROLLMENTS` (409) |

**subjects**

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| OB `master.create` / `master.update` (`subjects`) | `subjects:create/update` | name, code, class links | subject | `SUB_DUPLICATE_CODE` |
| SA `deleteSubject` (online-only soft delete) | `subjects:delete` | id | — | `SUB_IN_USE` (409, referenced by tests/marks) |
| SA `setWeeklySchedule` | `subjects:update` | subject, section, weekday slots | schedule (`timetable_slots` are cat. R — edited online-only) | `SUB_SCHEDULE_CONFLICT` |

**students** — reads: DAL (`students:{id}*`) on online-only screens, Dexie otherwise; admissions and profile edits are offline-capable (sync spec cat. M, 07 §0 `master.create`)

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| OB `master.create` (admit student: `students` + `guardians` + `enrollments` row images) | `students:create` | profile, guardians[], (class, section, batch), subjects | student + `admission_no` (allocated at sync apply; provisional `PRV-…` until ack per ADR-3/sync spec) | `STU_DUPLICATE_CNIC`, `CLS_CAPACITY_EXCEEDED` |
| OB `master.update` (student/guardian profile edits) | `students:update` | `changedFields` + `baseVersion` + HLC | student | conflicts merge field-level LWW; losers → `sync_conflicts` (sync spec §6) |
| SA `changeEnrollment` | `students:update` | new (class, section, batch), effective date | enrollment history row | `CLS_CAPACITY_EXCEEDED`, `STU_NOT_ACTIVE` |
| SA `setStudentStatus` | `students:update` | active/inactive + reason | student | — |
| SA `deleteStudent` | `students:delete` (admin) | soft delete | — | `STU_HAS_UNSETTLED_FEES` (409) |
| SA `addStudentNote` | `students:update` | note text | note | — |
| RH `GET /api/v1/exports/students-roster` | `reports:read` | `?format=csv\|xlsx` + list filters (reports pipeline key, 08 §7.2) | file stream | `RPT_RANGE_TOO_LARGE` |

**teachers**

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `createTeacher` / `updateTeacher` / `deleteTeacher` | `teachers:create/update/delete` | profile, qualification, salary (paisa), joining date | teacher | `TCH_DUPLICATE_CNIC`, `TCH_HAS_ASSIGNMENTS` (409, on delete) |
| SA `assignTeacher` | `teachers:update` | subject + (class, section, batch) groups | assignments (bumps `sync_scope_versions`) | `TCH_ASSIGNMENT_CONFLICT` |
| SA `requestUpload` / `confirmUpload` (shared, §8) | `teachers:update` | document metadata | signed URL / ready attachment | `VAL_FILE_TYPE`, `VAL_FILE_SIZE` |

**attendance** — one semantic op (`attendance.markSheet`) for student and teacher sheets; always an outbox mutation, even online (spec §6 cat. S)

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| OB `attendance.markSheet` (student sheet) | `attendance:create/update` (teacher: own; receptionist: students only) | (class, section, batch), date, exception entries only | canonical `sheet_id` + merged entries (union of exceptions, per-entry HLC LWW) | `ATT_DATE_IN_FUTURE`, `ATT_LOCKED_PERIOD` |
| OB `attendance.markSheet` (teacher variant, keyed `(teacher_id, date)`) | `attendance:create/update` (admin/receptionist) | teacher, date, status | entry | `ATT_DATE_IN_FUTURE` |
| SA `correctEntry` | `attendance:update` | entry id, new status, reason | entry (in-place, audited; never delete per ADR-6) | `ATT_LOCKED_PERIOD` |
| SA `approveLeave` | `attendance:approve` (admin) | leave request id | entry | — |

**fees** (highest priority) — collection/ledger screens read Dexie (06 §2.1); online-only surfaces read DAL (`fees:{id}:ledger:{studentId}`)

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `createFeeStructure` / `updateFeeStructure` | `fees:create/update` (online-only, effective-dated per sync spec §6) | kind (monthly/admission/registration/exam), amounts_paisa, effective_from, class links | structure | `FEE_STRUCTURE_OVERLAP` |
| SA `applyDiscount` / `applyScholarship` | `fees:approve` (admin) | student, structure, amount/percent, reason | discount row | `FEE_DISCOUNT_EXCEEDS_AMOUNT` |
| SA `applyFine` / `waiveFine` | `fees:update` / `fees:approve` | invoice, amount_paisa, reason | ledger row | `FEE_INVOICE_SETTLED` |
| OB `fees.recordPayment` | `fees:create` | client `paymentId` (uuidv7), student, invoice/period, amount_paisa, method | payment + official `receipt_no` allocated at apply (provisional `PRV-…` offline; idempotent on `(deviceId, mutationId)` + `paymentId`, §7.1) | `FEE_INVOICE_SETTLED`, `FEE_AMOUNT_INVALID`; duplicate suspicion → `held` `FEE_POSSIBLE_DUPLICATE` |
| SA `voidPayment` (`fees.voidPayment`) | `fees:approve` (admin; compensating row per ADR-6; online-only per 08 §1) | payment id, reason | void row | `FEE_RECEIPT_ALREADY_VOIDED` (409) |
| SA `resolveHeldPayment` | `fees:approve` (admin) | held payment id, `confirm\|void` | confirmed payment (number allocated now) or void | `FEE_HOLD_ALREADY_RESOLVED` |
| RH `GET /api/v1/exports/receipts/{paymentId}` | `fees:read` | — | `application/pdf` (official receipt, 08 §1) | `FEE_PAYMENT_NOT_FOUND` |

**expenses**

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `createExpenseCategory` | `expenses:update` (admin) | name (seeded set + custom) | category | `EXP_DUPLICATE_CATEGORY` |
| OB `expenses.createVoucher` (cat. F, offline-capable) | `expenses:create` | client `voucherId`, category, amount_paisa, date, attachment? | voucher + `voucher_no` allocated at apply (provisional `PRV-…` offline) | `EXP_AMOUNT_INVALID` |
| SA `approveVoucher` / `voidVoucher` | `expenses:approve` (admin) | voucher id (+ reason for void) | voucher / compensating void row | `EXP_VOUCHER_ALREADY_VOIDED` (409) |
| SA `upsertRecurringExpense` | `expenses:update` | category, amount_paisa, cadence, start/end | recurrence rule (materialized by the `materialize-recurring-expenses` job, 09 §5.2) | `EXP_RECURRENCE_INVALID` |
| SA `processTeacherSalary` | `expenses:create` + `teachers:read` | teacher, period, amount_paisa, deductions | salary voucher (feeds salary history + portal slip) | `EXP_SALARY_PERIOD_DUPLICATE` (409) |

**notifications** — engine internals owned by the notifications doc; surface here

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `markNotificationRead` / `markAllRead` | `notifications:read` | id(s) | — | — |
| SA `sendManualNotification` | `notifications:create` | audience, channel (in-app/SMS/push), body | outbox rows | `NTF_AUDIENCE_EMPTY` |
| SA `updateNotificationPreferences` | `notifications:update` | per-channel toggles | prefs | — |
| RH `GET /api/v1/notifications` | `notifications:read` (self) | `?unread=1&cursor=` | bell poll: unread count + latest (React Query 60 s, 09 §4.1) | — |
| RH `POST /api/v1/push-subscriptions` / `DELETE` | session (self) | endpoint, `p256dh`, `auth` keys | Web Push subscription upsert / removal (09 §4.2) | — |

**dashboard** — no mutations, no tables. Widgets are RSC `'use cache'` DAL reads (per-widget tags and `cacheLife` profiles owned by 07 §6.3), role-aware per ADR-5, degrading offline to Dexie-mirror recomputes with the "as of last sync" badge (07 §6.2). One HTTP surface — the hybrid (Class-C) widgets' online polling (06 §2.2):

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| RH `GET /api/v1/dashboard/{widget}` | `dashboard:read` (role-filtered widget set) | widget key + period params (Zod per widget) | `{ data, asOf }` — delegates to the same `'use cache'` helper the RSC widget uses (§4.3) | `DSH_UNKNOWN_WIDGET` (404) |

**announcements**

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `createAnnouncement` / `updateAnnouncement` | `announcements:create/update` | body, target (all/class/batch/teachers/parents), schedule_at?, expires_at?, channels | announcement | `ANN_TARGET_EMPTY`, `ANN_EXPIRY_BEFORE_SCHEDULE` |
| SA `approveAnnouncement` | `announcements:approve` (admin) | id | queued/sent (SMS via outbox) | `ANN_ALREADY_SENT` (409) |
| SA `cancelScheduledAnnouncement` | `announcements:update` | id | cancelled | `ANN_ALREADY_SENT` |
| SA `deleteAnnouncement` | `announcements:delete` (admin) | soft delete | — | — |

**question-bank** — online-only module (sync spec §10)

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `createQuestion` / `updateQuestion` / `deleteQuestion` | `question-bank:*` (teacher: own subjects) | type (mcq/short/long/tf), difficulty, subject, topic, body, answer | question | `QBK_QUESTION_IN_USE` (409, on delete) |
| SA `generateRandomPaper` | `question-bank:create` | subject, topic mix, difficulty distribution, counts, total marks | draft paper | `QBK_INSUFFICIENT_QUESTIONS` (409, details say which bucket) |
| SA `savePaper` | `question-bank:create` | draft (manual, random, or AI-reviewed) | immutable paper (`question-bank:{id}:papers:{paperId}` `max`) | — |
| RH `POST /api/v1/ai/generations` | `question-bank:create` | mode (`select`/`draft`) + constraints (subject/topics/difficulty/counts); NDJSON progress stream; optional `Idempotency-Key` (§7.3) | validated output persisted transactionally as draft paper / question drafts + `ai_generations` + `audit_logs` (doc 10 §3, which owns this surface) | `QBK_AI_OUTPUT_INVALID`, `QBK_AI_UNAVAILABLE` (503, retryable), `QBK_AI_QUOTA_EXCEEDED` |
| RH `GET /api/v1/ai/generations/{id}` | `question-bank:read` | — | generation status/result — stream-loss fallback (doc 10 §7) | — |
| SA `approveQuestionDraft` / `rejectQuestionDraft` / `finalizePaper` | `question-bank:update` (own subjects) | draft/paper id (+ review note) | approved question / rejected draft / locked paper (doc 10 §7) | `QBK_DRAFT_ALREADY_REVIEWED` |
| RH `GET /api/v1/exports/papers/{paperId}` | `question-bank:read` | `?key=1` for answer-key variant (08 §5) | `application/pdf` | `QBK_PAPER_NOT_FOUND` |

**test-sessions**

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| SA `createTestSession` / `updateTestSession` | `test-sessions:create/update` (teacher: own) | kind (monthly/mid/final/custom), classes, subjects, dates, duration, max marks, grading system | session | `TST_DATE_CONFLICT`, `TST_GRADING_INVALID` |
| SA `publishTestSession` | `test-sessions:approve` (admin) | id | published (visible to portal) | `TST_ALREADY_PUBLISHED` (409) |
| SA `cancelTestSession` | `test-sessions:update` | id, reason | cancelled | `TST_HAS_MARKS` (409) |

**marks** — entry op is sync cat. S (`marks.enterMarks`, per-cell merge), always an outbox mutation

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| OB `marks.enterMarks` | `marks:create/update` (teacher: own) | session, subject, cells[{student, marks, remarks}] | merged cells (per-cell HLC merge; grades/percent/rank recomputed in service) | `MRK_MARKS_EXCEED_MAX`, `MRK_RESULTS_PUBLISHED` (409, locked) |
| SA `publishResults` | `marks:approve` (admin) | session id | published; `updateTag marks:{id}:results:{sessionId}`; notification outbox | `MRK_INCOMPLETE_ENTRY` (409, details list gaps) |
| RH `GET /api/v1/exports/report-cards/{sessionId}/{studentId}` | `marks:read` (teacher: own scope) | — | `application/pdf` (08 §6.5) | `MRK_RESULTS_NOT_PUBLISHED` |
| RH `GET /api/v1/exports/report-cards/{sessionId}` | `marks:read` | `?classId=&sectionId=` (batch, capped at one section) | merged `application/pdf`, one page per student | `RPT_RANGE_TOO_LARGE` |

**portal** — deliberately **zero new endpoints**: the teacher portal composes the `attendance.markSheet` outbox mutation, `question-bank`/`test-sessions`/`marks` entries and Dexie/DAL reads under `(own)` scoping (ADR-5), plus RH `GET /api/v1/exports/salary-slips/{payslipId}` (`teachers:read` self, or admin) rendered from the `salary_payslips` row — keyed by **payslip** id per 08 §2.2, since a draft payslip exists before any expense voucher does. Duplicate portal endpoints would fork authz scoping in two places.

**reports** — reads: DAL (`src/server/dal/reports/`); live queries by default, semi-static aggregates behind `'use cache'` + `cacheLife('hours')` and `reports:{id}:*` tags, closed months from `monthly_finance_summaries` snapshots (strategies L/C/S, 08 §7). Export file responses themselves are never cached (§4.2)

| Entry | Permission | Request | Response | Key errors |
|---|---|---|---|---|
| RH `GET /api/v1/exports/{reportKey}` | `reports:read` + per-key permission (receptionist: fees/admissions keys only; teacher: own-scope attendance/marks keys) | `reportKey` ∈ the 19-key catalog owned by 08 §7.2 (`students-roster`, `admissions`, `attendance-register`, `attendance-summary`, `teacher-attendance`, `fee-collection-daily`, `fee-collection-monthly`, `fee-outstanding`, `defaulters-aging`, `student-ledger`, `expense-by-category`, `expense-register`, `salary-register`, `revenue-trend`, `profit-loss`, `test-results`, `session-gazette`, `top-students`, `report-cards`); `?format=pdf\|xlsx\|csv&from=&to=` + report filters | file stream | `RPT_UNKNOWN_REPORT` (404), `RPT_RANGE_TOO_LARGE` (400, details give max range) |

`GET /api/v1/exports/{reportKey}?{queryParams}` is the **single export inventory** — the module-owned exports of 07 (§1.6/§2.6/§3.6/§4.6/§5.6) ride the same handler under the report keys below (07's earlier per-module paths read as these keys); same conventions as the 08 §7.2 catalog (per-key permission checked in the export handler's DAL call, rate limit §6, audit-logged):

| Report key | Permission | Params | Formats |
|---|---|---|---|
| `timetable-section` | `classes:read` | `sectionId`, `batchId` | PDF |
| `timetable-teacher` | `classes:read` | `teacherId`, `batchId` | PDF |
| `capacity-utilization` | `classes:read` | `batchId` | CSV XLSX |
| `subject-allocations` | `subjects:read` | `batchId` | PDF XLSX |
| `students-roster` (existing 08 §7.2 key) | `students:read` | list filters (`batchId`, `classId`, `sectionId`, `status`) | XLSX CSV PDF |
| `student-profile` | `students:read` | `studentId` | PDF |
| `admissions-register` | `students:read` | `from`, `to` | PDF XLSX |
| `teachers-directory` | `teachers:read` | — | CSV XLSX |
| `teacher-workload` | `teachers:read` | `batchId` | PDF XLSX |
| `teacher-salary-history` | `teachers:read` (admin, or teacher self per 07 §4.4) | `teacherId` | PDF |
| `attendance-absentees` | `attendance:read` | `date` | PDF CSV |
| `attendance-register` (existing 08 §7.2 key) | `attendance:read` | `sectionId`, `month` | PDF XLSX |
| `attendance-student-statement` | `attendance:read` | `studentId`, `range` | PDF |
| `attendance-teacher-summary` | `teachers:read` | `month` | XLSX |

**platform (super-admin; outside the 15 modules, listed for completeness)** — SA `createInstitute`, `updateInstitute`, `provisionInstituteAdmin`, `startImpersonation` / `stopImpersonation` (time-boxed, `on_behalf_of` audit per ADR-2); permissions `institutes:*`, `institute-admins:*`, `institute-users:*`. Institute user management provisions accounts for the fixed tenant roles, changes roles, resets passwords and soft-deactivates accounts with session revocation and same-transaction audit. SA `revokeDevice` (`sync_devices.revoked_at`), SA `resolveConflict` (sync_conflicts review), SA `replayDeadLetter` — admin/platform sync-operations surface over the sync spec's tables.

### 10.3 Sync endpoints (defined by sync spec §5; transport facts restated only)

| Method + path | Auth | Request | Response | Key errors |
|---|---|---|---|---|
| POST `/api/v1/sync/register-device` | user JWT | `{ platform, clientBuild }` | `{ deviceId, deviceCode }` | `AUTH_UNAUTHENTICATED` |
| POST `/api/v1/sync/push` | device JWT | FIFO mutation batch (≤ 200 / 800 KB) | per-mutation `applied\|skipped\|held\|rejected` + effects | `SYNC_SEQUENCE_GAP` 409, `SYNC_UPGRADE_REQUIRED` 426, `SYNC_DEVICE_REVOKED` 401, `SYNC_SUPERSEDED` |
| POST `/api/v1/sync/pull` | device JWT | `{ cursor, scopeVersion, epoch }` | bucketed row deltas, `resetBuckets`, `lastMutationId` | `SYNC_DEVICE_REVOKED` 401 |
| POST `/api/v1/sync/bootstrap` | device JWT | `{ table, page }` | chunked snapshot + `startCursor` | `SYNC_DEVICE_REVOKED` 401 |

All four: dynamic, network-only past the service worker, `after()` for post-ack side effects, per-device Upstash lock + rate limits (§6).

### 10.4 Scheduled job endpoints

The platform cron catalog is **owned by the notifications doc (09 §5.2)** — its normative decision is the **D7 hybrid** ("Vercel Cron is the schedule, QStash is the delivery queue", 01 D7 / 09 §5.1). Two endpoint families, one auth mechanism each:

- **Scheduled ticks** — every `vercel.json` cron targets `GET /api/v1/cron/<job_key>` verified by `Authorization: Bearer ${CRON_SECRET}` (Zod-validated env; `createRoute({ auth: 'cron-secret' })`). Crons have no retries, so tick handlers are cheap idempotent *selectors*: a failed or missed period is re-attempted by the next tick through the `job_runs` gate (§7.5), and a persistently missed period pages via `health-scan` (11 §7). Manual re-runs and local dev use the same `curl -H "Authorization: Bearer $CRON_SECRET"` path.
- **QStash-delivered work** — work needing per-message retries and a browsable DLQ (SMS delivery batches; the delayed `ai-batch-poll` message) is enqueued by tick handlers as QStash messages targeting `POST /api/v1/jobs/<job_key>`, verified by `Upstash-Signature` (`@upstash/qstash` `Receiver`; a documented `Authorization: Bearer ${JOBS_DEV_SECRET}` path exists for dev/break-glass on `/jobs/*` only). Handlers return non-2xx to trigger QStash's retry + DLQ.

Either way, each handler acquires its `job_runs` row for idempotency (§7.5) and processes in bounded batches. Schedules fire in UTC; daily "local morning" jobs run **hourly** and gate on each institute's `institute_settings.timezone` (ADR-8) via `job_runs.period_key`, so per-tenant "today" resolves correctly.

Job keys, schedules, and owner services are specified in 09 §5.2 and not duplicated here. Cron ticks: `dispatch-outbox` (minutely drain of `outbox_events`), `generate-monthly-dues`, `apply-late-fees`, `fee-reminders` (the full T-3/due/overdue ladder — one job, staged), `monthly-close`, `birthday-digest`, `dispatch-announcements`, `materialize-recurring-expenses`, `ai-monthly-batch` (doc 10 §7), `health-scan`, `retention` (ADR-6 retention pruning; exact tables in 09 §5.2), and `cleanup-uploads` (daily; deletes `pending` attachments > 24 h, §8 — the one job this document contributes, now ratified into 09 §5.2's catalog). QStash jobs: `deliver-sms` (on-demand delivery batches from the dispatcher) and `ai-batch-poll` (delayed poll message, doc 10 §7). Aliases from earlier drafts (`monthly-dues`, `recurring-expenses`, `announcement-publisher`, `compaction`) read as `generate-monthly-dues`, `materialize-recurring-expenses`, `dispatch-announcements`, `retention` per 09 §5.2's alias map.

Tombstone compaction (epoch bump, sync spec §5) is deliberately **not** scheduled — it is destructive maintenance run manually from the platform module (09 §5.2 concurs).

### 10.5 Webhook endpoints

| Method + path | Auth | Request | Response | Key errors |
|---|---|---|---|---|
| POST `/api/v1/webhooks/sms/[provider]` | provider signature/token per adapter (Twilio `X-Twilio-Signature` HMAC; Eocean shared token + IP allowlist — 09 §7), verified before parse | delivery status report (provider schema → Zod) | `200 {}` always after verification; upsert by provider message id (§7.4) | `AUTH_WEBHOOK_SIGNATURE` 401 |

The `SmsProviderAdapter` interface (09 §4.3, `parseDlr`) keeps the webhook payload mapping provider-agnostic; adapters are Eocean (default) and Twilio (fallback), with procurement still open (09 open question 1, restated below).

### 10.6 Auth endpoints

`/api/v1/auth/[...nextauth]` (GET/POST) — Auth.js catch-all (login, refresh rotation, logout). Additionally `POST /api/v1/auth/token` (04 §1.6) exchanges a valid session cookie for a 15-minute device-bound JWE (`aud: 'sync'`) that the sync client sends in its `Authorization` header; rate-limited per §6. Contracts owned by the authentication architecture doc; listed here only so the `/api/v1` namespace is complete.

### 10.7 Health endpoint

`GET /api/v1/health` — public, unauthenticated, uncached: checks `SELECT 1` through the pooler and Redis `PING`, returns `{ ok, build, minClientSchema }`; polled by uptime monitoring every 60 s (11 §5). No tenant data, no session.

### 10.8 Versioning stance

- **Route Handlers:** URL versioning, `/api/v1`. Additive changes (new fields, new endpoints, new optional params) never bump; `/api/v2` only for breaking transport changes, and v1 then runs in parallel ≥ 90 days. This is deliberately coarse — the only long-lived HTTP clients are our own offline devices and webhook senders.
- **Sync payload evolution is NOT URL versioning:** the sync protocol has its own two-axis scheme (`schemaVersion`/`clientBuild` gate + per-mutation `opSchema` with server-side up-converters), owned by sync spec §8. `/api/v1/sync/*` stays `/v1` across op-schema generations.
- **Server Actions are unversioned** — they deploy atomically with the client that calls them. Deploy skew (a stale tab POSTing an old action id) is handled by enabling **Vercel Skew Protection** so in-flight clients pin to their deployment; belt-and-braces, the client shows a "new version — reload" toast on action-id failures. Offline clients are unaffected: their durable writes travel the versioned sync protocol, never Server Actions.

---

## Open questions

1. **SMS gateway procurement** — 09 §4.3 fixes the adapters (Eocean default, Twilio fallback) and thus the `/api/v1/webhooks/sms/[provider]` signature schemes; the actual contract, per-segment rate, and PTA sender-ID registration (09 open question 1) must still land before the notifications module ships.
2. **Vercel plan confirmation** — batch report-card PDFs for a full section (~60 students) need a function `maxDuration` of ~60 s; fine on Pro, not on Hobby. If Hobby, batch export becomes an async job + notification link.
3. **Urdu Nastaliq shaping in `@react-pdf/renderer`** — the CI golden-sample test decides; if it fails visual review, report-card templates move to the named Playwright/`@sparticuz/chromium` escape-hatch route (§9.2). Needs a native-reader sign-off, not just a pixel diff.
4. **Public `institute-assets` bucket** — logos are treated as non-sensitive and CDN-cacheable; confirm the owner is comfortable with logo URLs being unauthenticated.
5. **Log drain choice (Axiom)** — cost is fine at launch; revisit contractually if PII-adjacent metadata retention rules for this market require an in-region store.
6. **Idempotency for `sendManualNotification`** — currently guarded only by the outbox row's client-generated UUID; if double-send of bulk SMS proves painful in pilot, promote it to the Redis `Idempotency-Key` regime (§7.3).
7. **`cleanup-uploads` ratification** — **resolved**: 09 §5.2's catalog now carries the row (`cleanup-uploads`, daily `GET /api/v1/cron/cleanup-uploads`, owner platform), per 09's ownership of the platform cron catalog even for jobs owned by other modules.
8. **Cross-doc alignment sweep** — **resolved in this same change set** by the lead-architect rulings; no items remain pending:
   - *Scheduling*: 09 §5's **hybrid** is normative ("Vercel Cron is the schedule, QStash is the delivery queue", 01 D7) — this document's earlier "QStash for everything" §10.4 is rewritten to match; scheduled ticks are `GET /api/v1/cron/<job_key>` (`CRON_SECRET`), QStash-delivered work is `POST /api/v1/jobs/<job_key>` (`Upstash-Signature`); 01 §3/§4 and 11 keep the `/api/v1/cron/*` framing and the `CRON_SECRET` env row, 11 metric #12's `cron_runs` reads as `job_runs`, and `health-scan` has its home in 09 §5.2's catalog.
   - *Cache tags*: 01/06/08/11 now use §4.1's `cacheTagFor` grammar verbatim (`{module}:{instituteId}[:{qualifier}]`, institute id fixed second segment; extras `settings` and `platform:{resource}` only) — 06 §2.2's `inst:{id}:{resource}`, 08 §0.2's `{module}:{scope}:{id}`, 11 §7's `inst:{id}:{module}`, and 01 §4's tenant-less example are all amended; the profile registry is the built-ins plus `reference`/`roster` only (11 §7's `dashboard`/`static-shell` customs removed).
   - *Write path*: 08 §1.11 and 11 §7 now state `fees.recordPayment` (and every offline-capable intent) is **outbox-only** per §1.1/§7.1 — no Server Action exists; 11 §7's k6 target exercises the `/api/v1/sync/push` path.
   - *Exports*: 07 §*.6's per-module export paths are re-keyed into the single `GET /api/v1/exports/{reportKey}` inventory in §10.2 (14 module keys listed there); salary slips are keyed by payslip id per 08 §2.2.
