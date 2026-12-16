# 01 — High-Level Architecture & Feature Breakdown

**Status:** Accepted · **Date:** 2026-07-26 · **Conforms to:** `00-foundations.md` (all ADRs), `context/sync-decision.md` (sync spec) · **Next.js:** 16.2 idioms only (`proxy.ts`, `'use cache'`, `cacheLife`/`cacheTag`, `updateTag`, Server Actions, Route Handlers)

---

## 1. Executive summary

Institute-ERP is a multi-tenant Academy Management System for private academies in the Pakistan market (CNIC/B-Form identifiers, SMS-first parent communication, PKR money, `Asia/Karachi` default clock). Its architectural style is an **offline-first modular monolith**: one Next.js 16.2 App Router application deployed on Vercel, one Supabase Postgres database shared by all tenants, and a PWA client on every device that treats a local IndexedDB mirror — not the server — as the read/write surface for the daily-operations screens (admissions, fee collection, attendance, marks entry).

The system has two data planes that meet in one services layer:

1. **Online plane** — RSC pages read through a session-verified Data Access Layer with `'use cache'` component caching; mutations are Server Actions that validate with Zod, re-check permissions, run a transactional service, write `audit_logs`, and call `updateTag(tag)` for read-your-own-writes invalidation.
2. **Offline plane** — every offline-capable screen reads Dexie (`useLiveQuery`) and writes semantic mutations to a per-device outbox; a sync runner replays them FIFO to `POST /api/v1/sync/push` and pulls row deltas from `POST /api/v1/sync/pull` by per-institute `row_version` cursor. Both planes funnel through the same `src/server/services/` code, so every write — online or replayed — bumps sync counters, allocates business numbers, and audits identically.

### The eight defining decisions

| # | Decision | One-line rationale | Owned by |
|---|---|---|---|
| D1 | **Modular monolith on Next.js 16.2** — vertical feature modules under `src/features/`, hard `server-only` core, `src/app/` as routing shell only | One small team, one DB, one deploy; module boundaries (enforced by `eslint-plugin-boundaries`) keep a services extraction path open without paying distributed-systems tax now | ADR-1 |
| D2 | **Single Postgres, `institute_id` on every tenant row, Prisma-extension filtering + RLS defense-in-depth** | Row scoping gives cheap tenancy at dozens–hundreds of small institutes; RLS (`SET LOCAL app.institute_id`) catches any query the application layer misses | ADR-2 |
| D3 | **Client-generated UUIDv7 PKs; server-allocated business numbers** (`receipt_no`, `admission_no`, …) | Offline creation demands client ids; auditors demand gapless server-ordered receipt books — two different problems, two different mechanisms | ADR-3, sync spec §6 |
| D4 | **Sync = row-versioned delta pull + server-authoritative semantic-mutation push** (Proposal A chassis with held-payments, server up-converters, capture-only auth grace) | The server re-runs business rules on every replayed intent instead of trusting client row images — the only defensible posture when two receptionists collect cash for the same student offline | sync spec |
| D5 | **Static RBAC catalog in code, four fixed roles, permission-based enforcement in the DAL** | Type-checked, PR-reviewable, and — decisively — available offline inside the app bundle with zero staleness machinery | ADR-5 |
| D6 | **Cache Components as the only caching model**: `'use cache'` + `cacheLife`/`cacheTag`, `updateTag(tag)` in Server Actions, `revalidateTag(tag, 'max')` elsewhere; session values passed into cached scopes as arguments | One invalidation vocabulary across all fifteen modules; static shell + streamed dynamic holes gives the "extremely fast page loads" requirement for free | ADR-1 |
| D7 | **Vercel Cron ticks + Upstash QStash delivery queue** for reminders/SMS/push (QStash **adopted**) | Serverless has no resident worker; cron provides the schedule, QStash provides durable per-message delivery with retries and a dead-letter queue — hand-rolling either on `setInterval` is not an option on Vercel | this doc §5, detailed in the notification architecture doc |
| D8 | **Integer paisa money, UTC instants + plain `DATE` civil dates, Zod at every boundary, single `audit_logs` envelope** | The conventions that make F/M/S-category sync merges, fee arithmetic, and the one-sheet-per-class-day constraint provable rather than hopeful | ADR-6/7/8/9 |

Scale posture: comfortable to ~5,000 students per institute and hundreds of institutes on this exact shape; the 50,000-student path is per-table-group sync-counter sharding (in-protocol, sync spec §3.1) plus the per-institute `database_url` graduation route (ADR-2) — data moves, not redesigns.

---

## 2. Complete feature breakdown

Phase-0 foundations are cross-cutting infrastructure, not modules (ADR-10); they are listed first because every module row below assumes them. Priorities: **P0** = must exist for first paying institute; **P1** = first full release; **P2** = fast-follow. "Depends on" lists module keys (ADR-10) or `phase-0`. Offline capability per feature follows the sync spec's entity categories (§4, §10) — noted where it drives design.

### Phase 0 — foundations (before module 1)

| Area | Features | Priority |
|---|---|---|
| Auth | Auth.js (NextAuth v5) credentials login; 15-min access JWT + rotating refresh (30-day absolute); session management; login history; `session_cache` snapshot for the 14-day offline window; capture-only grace mode | P0 |
| Tenancy | `institutes` + `institute_settings` tables; Prisma client extension injecting `institute_id`; RLS policies + `SET LOCAL` helper in `src/server/db/`; per-institute `number_sequences` | P0 |
| RBAC | `src/lib/permissions/` catalog assembled from feature `permissions.ts`; `requirePermission(ctx, …)` in DAL/services; `forbidden()`/`unauthorized()` file conventions (`experimental.authInterrupts`) | P0 |
| Offline shell | `src/offline/`: Dexie schema (`db.ts`), outbox, sync client, HLC, PIN-wrapped crypto; Serwist SW compiled by esbuild in CI; `register-device`/`push`/`pull`/`bootstrap` Route Handlers; update toast + `SKIP_WAITING` flow; version gate (`426 SYNC_UPGRADE_REQUIRED`) | P0 |
| Platform module | Super-admin console under `(platform)`: institute CRUD, institute-admin provisioning, time-boxed audited impersonation, device dashboard (`sync_devices`, revocation) | P0 (impersonation P1) |
| App shell UI | Sidebar + top nav, theme/dark mode, command palette, loading/empty/error/skeleton states, responsive layout, `manifest.ts`, offline fallback document | P0 |

### The 15 modules

| # | Module | Features (epics) | Priority | Depends on |
|---|---|---|---|---|
| 1 | `classes` | Academic sessions/batches CRUD (e.g. "2026-27"); classes (grade levels) CRUD; sections CRUD; capacity per class-section-batch; weekly schedule grid | P0 (schedule P1) | phase-0 |
| 2 | `subjects` | Subject CRUD with codes; subject↔class mapping; teacher-subject assignment (feeds `teacher_assignments`); weekly period schedule | P0 (schedule P1) | classes |
| 3 | `students` | Admission wizard (server-allocated `admission_no`, offline-capable with provisional ref); profile (CNIC/B-Form, DOB, gender, address, photo); guardians with multiple phones + emergency contact; enrollment into (class, section, batch) + enrollment history; per-student subject selection; active/inactive status; search + filters (class/section/batch/status); notes; CSV export (online-only) | P0 (export P1) | classes |
| 4 | `teachers` | Profile (qualification, joining date, experience); salary configuration + salary history; class/section/batch + subject assignments; document uploads (Supabase Storage, online-only); performance notes | P0 (documents, performance notes P1) | subjects |
| 5 | `attendance` | Exception-based student marking, one sheet per (class, section, batch, day), statuses present/absent/late/leave/half-day, offline with union-merge; teacher attendance (same mechanism keyed teacher+date); calendar view; monthly summaries; leave approval (admin `attendance:approve`, online-only) | P0 (calendar, approval P1) | students, teachers |
| 6 | `fees` | Fee structures per class/batch (monthly, admission, registration, exam — effective-dated, edited online-only); monthly invoice generation run (server cron); discounts + scholarships (admin-approved); fines + late fees (institute-configurable rules); payment collection incl. partial and advance, offline with provisional receipt `PRV-{device}-{seq}` and held-duplicate resolution; receipt print + PDF; payment void (admin `fees:approve`, compensating row, online-only); student ledger; outstanding balances + defaulter list; SMS due-date and overdue reminders (via notifications); collection + monthly fee reports | **P0 — highest priority** (reports P1) | students; reminders need notifications |
| 7 | `expenses` | Category management (salary, rent, electricity, gas, internet, water, cleaning, office supplies, maintenance, misc); voucher entry (server `voucher_no`, offline-capable); teacher-salary vouchers linked to `teachers`; recurring expense templates (cron-generated); invoice/receipt attachments (Storage, online-only); voucher approval (`expenses:approve`); monthly reports + charts | P1 (recurring, approval workflow P2) | teachers |
| 8 | `notifications` | Central `notifications` table + in-app inbox/bell; SMS engine — provider-agnostic adapter, per-institute sender config, templates (Urdu/English), delivery-status webhook ingestion; Web Push (VAPID, `push_subscriptions`); scheduler — Vercel Cron ticks enqueue QStash jobs; retry with backoff + dead-letter surface; notification log with per-message status | P0 for SMS engine + scheduler (fee reminders depend on it); in-app P1; push P2 | students, teachers |
| 9 | `dashboard` | Role-aware widget grid: total students, active teachers, monthly income/expenses, pending fees, fee-collection graph, expense graph, attendance summary, upcoming tests, upcoming birthdays, recent announcements, notifications, quick actions; cached aggregates (`'use cache'` + `cacheTag` per widget family); offline degraded mode from local mirror with "as of last sync" badge | P1 (income/attendance widgets P0-adjacent, ship with fees) | attendance, fees, expenses, notifications |
| 10 | `announcements` | Compose + target (all students / class / batch / teachers / parents); SMS fan-out via notifications; schedule-at + expiry date; approval for scheduled send (`announcements:approve`); read tracking in-app | P1 (read tracking P2) | notifications |
| 11 | `question-bank` | Question CRUD — MCQ, short, long, true/false; difficulty + subject + topic taxonomy; manual paper builder; random paper generation by blueprint (marks distribution, difficulty mix); **AI paper generation** (Anthropic API, structured output validated by Zod, teacher reviews before save); paper PDF/print + answer key. Entire module online-only (sync spec §10) | P1 (AI generation P2) | subjects |
| 12 | `test-sessions` | Session types (monthly, mid-term, final, custom); assign classes, subjects, teachers, dates, duration, total marks; grading-system definitions (grade bands, edited online-only); publish/schedule approval | P1 | question-bank, classes |
| 13 | `marks` | Marks entry grid per (test session, class-section, subject) — offline-capable, per-cell HLC merge; grade + percentage calculation; rank/position within class-section; teacher remarks; result publish approval (`marks:approve`, online-only); report card PDF + print; result history per student | P1 | test-sessions |
| 14 | `portal` | Teacher dashboard (own classes, today's schedule, pending marks); own attendance view; assigned class/subject student lists; attendance marking (own scope); test creation + marks entry (composed from 11–13); salary slips (pull-only mirror); announcements feed; profile self-service; notifications | P1 | attendance, question-bank, test-sessions, marks |
| 15 | `reports` | Report library: student, attendance, fee, expense, teacher, revenue, profit/loss, admission, test reports; top students; defaulters; export to PDF, Excel, CSV; all online-only, streamed from Route Handlers under `/api/v1/exports/` | P1 for fee/defaulter/attendance reports; P2 remainder | all above |

Build order is exactly ADR-10's order; priorities above say how deep to build each module on the first pass (e.g. `expenses` is built at position 7 but its recurring-template feature can trail).

---

## 3. System architecture diagram

```mermaid
flowchart LR
  subgraph DEVICES["PWA clients (receptionist desk, teacher phone, admin laptop)"]
    UI["React 19 UI<br/>shadcn/ui + React Query<br/>useLiveQuery reads"]
    SW["Service worker (Serwist)<br/>precache shell, CacheFirst assets,<br/>offline fallback; /api/v1/sync/* bypassed"]
    DX[("Dexie / IndexedDB<br/>local mirror (Postgres subset)<br/>+ outbox + sync_state + session_cache")]
    UI <--> DX
    SW -.->|"serves shell offline"| UI
  end

  subgraph VERCEL["Vercel — Next.js 16.2 app (one deployable)"]
    PX["proxy.ts (Node runtime)<br/>optimistic auth redirects, requestId"]
    RSC["RSC pages<br/>'use cache' + cacheLife/cacheTag<br/>reads via DAL"]
    SA["Server Actions<br/>Zod parse → authz → service tx<br/>updateTag(tag)"]
    RH["Route Handlers /api/v1<br/>sync: register-device|push|pull|bootstrap<br/>cron/* · jobs/* · webhooks/sms · exports/* · ai/*"]
    SVC["src/server: services · repositories<br/>Prisma + tenant extension · jobs"]
    PX --> RSC
    PX --> SA
    PX --> RH
    RSC --> SVC
    SA --> SVC
    RH --> SVC
  end

  subgraph SUPABASE["Supabase"]
    PG[("Postgres + RLS<br/>tenant tables · number_sequences<br/>sync_* tables · audit_logs")]
    ST[("Storage<br/>student photos · teacher docs<br/>expense attachments")]
  end

  subgraph UPSTASH["Upstash"]
    RD[("Redis<br/>@upstash/ratelimit · per-device push locks<br/>hot aggregate cache")]
    QS["QStash (adopted)<br/>durable delivery jobs<br/>retry + DLQ"]
  end

  SMS["SMS gateway (PK aggregator)<br/>fee reminders · announcements"]
  ANT["Anthropic API<br/>claude-opus-4-8 · @anthropic-ai/sdk<br/>AI paper generation"]
  WP["Web Push services<br/>(browser push endpoints, VAPID)"]
  CRON["Vercel Cron<br/>reminder tick · monthly dues run<br/>recurring expenses · retention"]

  UI -->|"HTTPS: RSC nav, Server Actions POST"| PX
  DX -->|"sync push/pull (JWT header)"| RH
  SVC --> PG
  SVC --> ST
  RH --> RD
  SVC --> RD
  SVC -->|"enqueue message jobs"| QS
  QS -->|"POST /api/v1/jobs/deliver-sms (Upstash-Signature)"| RH
  SVC --> SMS
  SMS -->|"delivery-status webhook"| RH
  SVC --> ANT
  SVC --> WP
  CRON -->|"scheduled GET, Bearer CRON_SECRET"| RH
```

Reading the diagram:

- **Everything server-side is one deployable** (D1). `proxy.ts` (formerly middleware) only does optimistic redirects and stamps `requestId`; real authorization is in the DAL/services inside `SVC`.
- **The sync endpoints are plain Route Handlers** — dynamic by default in Next 16.2, no `'use cache'` near them, JWT in the `Authorization` header so the service worker never needs cookies. The SW deliberately never intercepts `/api/v1/sync/*` (sync spec §8): a stale SW can never corrupt sync.
- **Upstash Redis** serves three narrow jobs: sliding-window rate limits on sync and auth endpoints, a per-device lock serializing concurrent pushes, and optional caching of expensive dashboard aggregates. It is *not* a source of truth for anything.
- **QStash is adopted** (resolving the "if adopted" question): Vercel Cron fires coarse ticks (`GET /api/v1/cron/fee-reminders` daily per-institute-timezone, `/api/v1/cron/generate-monthly-dues` monthly, `/api/v1/cron/materialize-recurring-expenses`, `/api/v1/cron/retention` — all behind `Authorization: Bearer CRON_SECRET`); the tick handler *selects* recipients and enqueues one QStash job per message batch; QStash calls back the delivery handler (`POST /api/v1/jobs/deliver-sms`, verified via `Upstash-Signature`) with automatic retries and a dead-letter queue. Rejected: BullMQ/pg-boss workers (require a resident process Vercel doesn't give us) and doing retries inside the cron invocation (a 60s function timeout is not a delivery guarantee). Details — templates, throttling, provider adapter — belong to the notification architecture document.
- **SMS gateway** is behind a driver interface in `src/server/services/sms/`; the concrete Pakistani aggregator is a commercial choice (Open questions). Twilio is rejected as the primary (PK termination cost and branded-sender-ID requirements favor local aggregators).
- **Anthropic API**: AI paper generation calls `claude-opus-4-8` via the official `@anthropic-ai/sdk` from a server-side service (never from the client), requests structured JSON via `output_config.format`, and re-validates the output with the module's Zod schema before anything is persisted (ADR-9: AI output is a validation boundary like any other).

---

## 4. Three annotated request lifecycles

### 4.1 Online read — students list page (RSC + `'use cache'`)

```
GET /students?class=11&section=A
 1. proxy.ts: session cookie present? (optimistic only) → stamp requestId → continue
 2. src/app/(institute)/students/page.tsx  (RSC, routing shell)
      const session = await verifySession()            // DAL; await cookies() HERE,
      const { instituteId, role, userId } = session    // outside any cached scope
      return <StudentsTable promise={listStudents(instituteId, role, filters)} />
 3. features/students/queries.ts → server/dal/students.ts
      async function listStudents(instituteId, role, filters) {
        'use cache'                                    // args form the cache key —
        cacheLife('minutes')                           // tenant-safe by construction
        cacheTag(`students:${instituteId}`)
        return studentRepo.list(instituteId, filters)  // Prisma ext injects institute_id;
      }                                                // tx sets app.institute_id for RLS
 4. Static shell renders instantly; the table streams into its Suspense hole.
 5. Next navigation within cacheLife window: served from cache, zero DB work.
```

Annotations: (a) session-derived values are **arguments** to the cached function — cached scopes never touch `cookies()`/`headers()` (Next 16 rule, ADR-1); (b) the tag embeds `instituteId`, so invalidation is tenant-scoped; (c) teacher role narrows the query to assigned groups inside the DAL (ADR-5 data-driven scoping), and role is part of the cache key because it's an argument.

### 4.2 Online-only write — void a fee payment (Server Action + `updateTag`)

```
Client: <VoidPaymentDialog> (react-hook-form + zodResolver(voidPaymentSchema)) submits
 1. features/fees/actions.ts :: voidPayment(input)     ('use server')
 2. Zod re-parse on the server (client parse was UX; this is the contract)
 3. requirePermission(ctx, 'fees:approve')             // Server Actions are public POSTs —
                                                       // never trust the caller
 4. server/services/fees/void-payment.ts — ONE transaction (SERIALIZABLE, money path):
      a. re-check state: already voided? → FEE_RECEIPT_ALREADY_VOIDED (409)
      b. insert compensating void row referencing the payment   // ADR-6: the original
                                                                // fee_payments row is never
                                                                // mutated or deleted
      c. bump institute_sync_counters → assign row_version   // offline devices' mirrored
                                                             // ledgers see the void via pull
      d. write audit_logs { actor, action:'fees.payment.voided',
                            before/after, requestId, source:'online' }
 5. updateTag(`fees:${instituteId}`)                   // immediate read-your-own-writes:
    updateTag(`fees:${instituteId}:ledger:${studentId}`)  // the admin sees the corrected
                                                          // balance on the very next render
 6. return { ok: true, data: { voidId } }              // discriminated union, never throw
    — failure path: { ok: false, error: { code:'FEE_…', requestId } }
```

Annotations: (a) `updateTag(tag)` is the Server-Action-only immediate-expiry primitive; background invalidation elsewhere (the sync push handler, cron jobs) uses `revalidateTag(tag, 'max')`; (b) step 4c is why online and offline writes can share one cursor stream — every online mutation is pull-visible to offline devices; (c) this surface exists only because `voidPayment` is an **online-only** intent (03 §1.1) — voids, approvals, result publishing, structure edits, held-payment resolution. Offline-capable intents (`fees.recordPayment`, `attendance.markSheet`, `marks.enterMarks`, `master.create`/`master.update`, `expenses.createVoucher`) have **no Server Action at all**; they take the §4.3 path even when online.

### 4.3 Outbox write → sync — fee collected, connectivity optional

This is the **only** write path for offline-capable intents (03 §1.1): `fees.recordPayment` is enqueued to the Dexie outbox even when online — the shown scenario just has an unusually long gap between steps 3 and 4.

```
OFFLINE (receptionist desk, 11:40 AM, DSL down)
 1. One Dexie transaction: outbox.add({ mutationId: 4102 (auto-inc, gap-free),
      type:'fees.recordPayment', opSchema: 2, hlc, args:{ paymentId: uuidv7,
      amountPaisa: 350000, provisionalReceiptNo:'PRV-K7QX-000123', … } })
    + optimistic fee_payments mirror row { _pending: true }
 2. useLiveQuery re-renders: invoice shows settled; UI blocks double collection
 3. Provisional slip prints from the mirror (print CSS, no server): shows
    PRV-K7QX-000123, a QR of the payment UUID, and the footer
    "Provisional receipt — official number issues on sync."

LATER (2:15 PM, connectivity returns — 'online' event)
 4. Sync runner (single instance via Web Locks) → push-then-pull:
    POST /api/v1/sync/push { deviceId, schemaVersion, mutations: [4099..4104] }
 5. Server, per mutation, own transaction (money = SERIALIZABLE):
      dedupe on (deviceId, mutationId) → skipped w/ stored result if replayed
      → rebase handler re-runs authz + rules against CURRENT state
      → duplicate-payment check: same (student, invoice) from another device
        within 7 days? → persist as status='held', NO receipt number,
        admin resolution task (graft G1) — else:
      → allocate official receipt_no → bump counters → audit_logs source:'sync'
 6. Ack: { mutationId: 4102, status:'applied',
           effects:{ receiptNo:'RCP-2026-000891', rowVersions:[184301] } }
 7. POST /api/v1/sync/pull { cursor: 184223, scopeVersion, epoch }
    → changes include the canonical fee_payments row (own write, official number)
 8. One Dexie tx: upsert rows + persist cursor 184307 → drop _pending
    → prune outbox ≤ lastMutationId. liveQuery re-renders: ledger and any
    reprint now show RCP-2026-000891 with PRV-… as a searchable alias.
```

Annotations: (a) an interrupted push is blind-resend-safe — dedupe returns the *same* receipt number (sync spec §9); (b) a deterministic rejection (`PERM_FORBIDDEN`, `VAL_…`) advances the watermark and dead-letters visibly instead of wedging the queue; (c) if the receptionist's `offlineGraceUntil` had lapsed, this specific mutation type still queues in capture-only mode behind a re-login banner — cash is never lost over a token (graft G3); (d) when the device is online, steps 1–8 run identically with the outbox flushing near-instantly (`fees.recordPayment` bypasses the sync runner's 5 s debounce), and the rebase handler remains the sole adapter into `server/services/fees/` — same Zod parse, authz re-check, and transaction as §4.2's Action envelope, but cache invalidation comes from the push Route Handler calling `revalidateTag(tag, 'max')` post-commit via `after()`, since `updateTag` is Server-Action-only.

---

## 5. Technology choices

| Layer | Choice (exact package) | Why | Rejected |
|---|---|---|---|
| Framework | `next@16.2` App Router, `react@19.2`, TypeScript strict, `reactCompiler: true`, `typedRoutes: true` | Fixed by requirements; Cache Components + Server Actions collapse the API tier | Separate NestJS backend (ADR-1) |
| Styling/UI | `tailwindcss@4`, shadcn/ui (`components/ui`), `lucide-react`, `cmdk` (command palette) | Fixed by requirements; shadcn is copy-in, so offline bundles carry no runtime UI dependency surprises | MUI/Ant (heavier, harder to theme) |
| ORM/DB | `prisma` + `@prisma/client` (multi-file schema, one file per module), Supabase Postgres | Fixed; Prisma client extension is the tenancy choke point (ADR-2) | Drizzle (no requirement), Neon (Supabase chosen for Storage co-location) |
| Auth | `next-auth@5` (Auth.js), JWT strategy + rotating refresh | Fixed; JWT-in-header works from the SW/sync client without cookies | Session-in-DB only (breaks offline window) |
| Validation | `zod` (schemas in `features/*/schemas.ts`, env in `src/lib/env.ts`) | ADR-9: one schema shared by form, action, route handler, sync payload, AI output | class-validator, yup |
| Client data | `@tanstack/react-query` (online interactive data), `dexie@4` + `dexie-react-hooks` (offline mirror reads) | React Query for online-only screens (reports, question bank); Dexie `liveQuery` for every offline-capable screen — server never on that read path | SQLite-wasm/OPFS (sync spec §2: COOP/COEP, wasm weight, flaky on cheap hardware) |
| Service worker | `serwist` core, compiled from `src/offline/sw.ts` by **esbuild in CI** | Turbopack is the Next 16 default; the `@serwist/next` webpack plugin is not a safe dependency | Hand-rolled SW, Workbox-webpack |
| IDs | `uuid` (`v7()`) | ADR-3; RFC 9562, time-ordered, native `uuid` column | ULID/CUID2, bigserial |
| Rate limit / locks | `@upstash/redis`, `@upstash/ratelimit` | Serverless-native HTTP Redis; sliding windows on sync/auth; per-device push lock | ioredis (TCP conns from lambdas) |
| Job delivery | `@upstash/qstash` + Vercel Cron (`vercel.json` crons → `/api/v1/cron/*`) | D7: cron = tick, QStash = durable retryable delivery + DLQ | BullMQ/pg-boss (need resident worker), cron-only retries |
| SMS | Driver interface in `src/server/services/sms/`; PK aggregator behind it; webhook ingestion at `/api/v1/webhooks/sms` | Branded sender IDs + PKR-viable pricing require a local aggregator; the adapter keeps us vendor-portable | Twilio as primary (cost/deliverability in PK) |
| Web Push | `web-push` (VAPID), `push_subscriptions` table | Standard platform API; no vendor lock | FCM SDK dependency for web |
| AI | `@anthropic-ai/sdk`, model **`claude-opus-4-8`**, structured JSON via `output_config.format`, Zod re-validation, streaming for long papers | Strong structured-output support; server-side only; output is a trust boundary (ADR-9) | Client-side calls (key exposure), free-text parsing |
| PDF | `@react-pdf/renderer` for server PDFs (receipts, report cards, papers); print CSS for offline provisional receipts | Pure-JS PDF works inside Vercel functions; offline printing must not require a server | Puppeteer/Chromium (cold start + size on serverless) |
| Excel/CSV | `exceljs` (xlsx), CSV via streamed Route Handlers under `/api/v1/exports/` | Streaming keeps big defaulter exports inside function memory limits | SheetJS (licensing) |
| Charts | `recharts` (shadcn/ui chart primitives wrap it) | Fixed look-and-feel with the chosen UI kit; SSR-friendly | Chart.js, ECharts |
| Forms | `react-hook-form` + `@hookform/resolvers` (zodResolver) | Shares the module Zod schema verbatim (ADR-9) | Formik |
| Boundaries/lint | `eslint-plugin-boundaries`, ESLint flat config CLI (Next 16 removed `next lint`) | Enforces "features never import each other's internals" (ADR-1) | Convention-only discipline |
| Observability | `instrumentation.ts` (OpenTelemetry), structured logs keyed by `requestId`, Sentry | Next 16 first-class hook; `requestId` joins logs ↔ `audit_logs` | — |

---

## 6. Why a modular monolith now — and the future service seams

**Why now.** The forces all point the same way: (1) a 1–2 person team — every network boundary added is a second codebase to version, deploy, and debug; (2) one Postgres database — the transactional invariants that matter most (receipt allocation + payment insert + audit row in one transaction; attendance-sheet upsert under a natural-key constraint) live *inside* single-database transactions, which microservices would convert into sagas for zero benefit at this scale; (3) offline-first makes the client the distributed system already — the outbox/replay protocol is the hard concurrency problem, and it demands exactly one authoritative apply path (`src/server/services/`), which a monolith gives naturally; (4) Vercel deployment favors one Next.js app; (5) Zod schemas, permission catalog, and money/date utilities are shared between client bundle, Server Actions, and sync handlers — one repo, one import graph, zero contract drift.

**How the monolith stays modular.** Feature folders own their schemas, actions, queries, and permission constants; `src/server` is `server-only`; `eslint-plugin-boundaries` fails CI on cross-feature internal imports; events are named `module.entity.past_verb` so an in-process dispatch today can become a queue topic tomorrow without renaming anything; every table already carries `institute_id`, so data partitioning is a `WHERE` clause, not a migration.

**The seams, in the order they would realistically be cut:**

| Seam | Trigger to extract | What moves | Why it's already loose |
|---|---|---|---|
| 1. Notification dispatch | SMS volume / provider SLAs demand independent scaling & retries beyond QStash | QStash consumers → a small worker service owning SMS/push delivery + provider webhooks | Already asynchronous behind QStash; contract is the job payload, not a function call |
| 2. Reports & exports | Long-running P&L/Excel jobs starving function limits | `/api/v1/exports/*` + report queries → a read-only service on a Postgres read replica | Reports module is read-only by design (ADR-10 #15); zero write coupling |
| 3. AI paper generation | Latency isolation, token-budget management, model A/B | `ai/*` service calling Anthropic; app talks to it over the same Zod-validated contract | Online-only, stateless, already a single service module |
| 4. Sync gateway | Fleet size makes push/pull the dominant traffic class | The four sync Route Handlers + rebase handlers → dedicated service in front of the same DB | Protocol is versioned HTTP + `sync_*` tables; clients never notice a host change |
| 5. Platform/provisioning | Many institutes, billing, self-serve signup | `(platform)` module → control-plane service | Platform tables are already policy-separated from tenant tables (ADR-2) |
| 6. Per-tenant database | One institute outgrows shared Postgres | Filtered dump + `database_url` routing entry (ADR-2) | Not a service split — the sanctioned data-plane escape hatch |

The explicit non-goal: never split `students`/`fees`/`attendance` from each other. They share the tightest transactional invariants (enrollment ↔ invoicing ↔ ledger) and would be the textbook distributed-monolith mistake.

---

## Open questions

1. **SMS provider selection (commercial):** which Pakistani aggregator (branded sender ID support, per-SMS PKR pricing, delivery-report webhook quality) — the adapter interface is fixed; the default driver needs a signed contract. Needs owner decision before the fees module's reminder feature ships.
2. **QStash quota fit:** adopted per D7, but monthly message volume per institute (reminders × students × 2 runs) should be projected against Upstash QStash pricing tiers before P0 launch; fallback is the same handler driven by finer-grained Vercel Cron ticks with DB-backed retry state (worse DLQ ergonomics, zero new vendor).
3. **Fee reminder consent/opt-out:** do guardians need an opt-out flag per PTA/regulatory expectations for transactional vs promotional SMS in Pakistan? Affects `guardians` schema (a boolean now is cheap).
4. **AI generation budget:** `claude-opus-4-8` per-paper token cost is small but nonzero; should AI paper generation be metered per institute (a `usage_counters` row) or flat? Cheap to add at schema time, annoying later.
5. **Report-card branding:** per-institute logo/letterhead on PDFs implies a Storage-backed asset + settings entry — assumed yes in the UI architecture doc, confirm with owner.

---
*Cross-references: database design (`03-…`) must realize the tables named here exactly as mapped in ADR-4; the API architecture doc owns the full endpoint table for `/api/v1/*`; the notification architecture doc owns QStash job shapes and SMS templates; the sync spec exclusively owns everything in §4.3.*
