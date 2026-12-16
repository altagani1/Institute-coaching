# 12 — Roadmap, Testing Strategy, Packages, Risks, and Final Implementation Sequence

**Status:** Accepted · **Date:** 2026-07-26 · **Depends on:** `00-foundations.md` (all ADRs), `context/sync-decision.md` (sync spec), `01-overview.md` (module scope table, D1–D7), `06-frontend-ui.md` (UI stack), `10-ai.md` (AI service). This document owns: phase plan, test policy, the consolidated package list, version-pinning policy, risk register, and the launch checklist. It re-decides nothing owned elsewhere.

---

## 1. Development roadmap

### 1.0 Planning assumptions

- **Team:** 1 senior full-stack developer (architecture owner) + 1 mid-level full-stack developer. Durations below assume both at ~80% focused capacity. **Solo-dev correction factor: ×1.6** on every phase (not ×2 — much of the work is serial anyway).
- **Cadence:** weekly deploys to a staging Vercel project from `main`; every phase ends with a recorded demo against the exit criteria plus a retro that can re-scope the next phase. A ~15% buffer is already baked into each estimate; do not add another.
- **Definition of done (every phase):** exit criteria demoed on staging; the phase's testing-focus suites green in CI; no `P0`-severity items in the risk register's early-warning column firing; docs 00/sync-spec amendments (if any) merged in the same PR as the change (per 00-foundations amendment process).
- **Priorities vs phases:** `01-overview.md` labels features P0/P1/P2 by *release priority*; this document sequences *build phases*. The mapping is explicit per phase below — e.g. the fee module's P0-priority features land in Phase 2, its P1 report features in Phase 6.

### 1.1 Why offline-first is scaffolded in Phase 0 (non-negotiable)

Retrofitting offline onto an online-first CRUD app is not a feature addition; it is a rewrite of every data path in the product. Concretely:

1. **Reads change owner.** On every offline-capable screen the Dexie mirror is the single source of truth and `useLiveQuery` is the read primitive (sync spec §2). A screen built against RSC/DAL reads has the wrong data layer and must be rebuilt, not patched.
2. **Writes change shape.** Online-first writes are "call the server, render the result." Offline-first writes are "enqueue a semantic mutation + optimistic `_pending` row in one Dexie transaction" (sync spec §5). Every form, every action envelope, every error path differs.
3. **The schema is different on day one.** `version`, `row_version`, `hlc`, `field_hlc`, tombstones, `sync_*` tables, `institute_sync_counters` (sync spec §3) must exist before the first real row is written, or every table gets a disruptive migration later.
4. **IDs and business numbers.** Client-generated UUIDv7 PKs with no DB default (ADR-3) and provisional-vs-official receipt numbering (sync spec §6) are structural: server-default IDs or server-round-trip numbering baked into early modules poisons everything downstream.
5. **One apply path.** Online Server Actions and sync rebase handlers must funnel through the same `src/server/services/` functions so every write bumps `row_version` (sync spec §3.1). If services are written without that funnel, each one gets rewritten when sync arrives.
6. **Build pipeline.** The Serwist SW is compiled by esbuild in CI (Turbopack has no plugin path; sync spec §8); the update-gate protocol (`426 SYNC_UPGRADE_REQUIRED`) constrains how we deploy from the very first release.

Therefore P0 builds the entire sync **chassis** — Dexie schema, outbox, HLC, four sync Route Handlers, rebase-handler dispatcher, SW + update flow, version gate — proven end-to-end on one walking-skeleton entity (`classes`). What P0 does **not** build is the offline *hardening* long tail: conflict-review UI, held-payment resolution, PIN-wrapped crypto at rest, device dashboard, chaos drills. Those land in Phase 3, once real modules generate real conflicts to review. Chassis early, polish later — the reverse order is a rewrite.

### 1.2 Phase overview

| Phase | Name | Duration | Modules (ADR-10 keys) | Hard dependency |
|---|---|---|---|---|
| P0 | Foundations, auth, tenancy, offline chassis | 7 weeks | phase-0 cross-cutting (no modules) | — |
| P1 | Academic core | 6 weeks | 1 `classes`, 2 `subjects`, 3 `students`, 4 `teachers`, 5 `attendance` | P0 |
| P2 | Fees, receipts, expenses core, notification engine skeleton | 6 weeks | 6 `fees`, 7 `expenses` (core), 8 `notifications` (engine, dev driver) | P1 |
| P3 | Offline/PWA hardening + pilot go-live | 4 weeks | cross-cutting + platform | P2 |
| P4 | Notifications GA, announcements, dashboard | 4 weeks | 8 `notifications` (SMS GA, in-app, push), 10 `announcements`, 9 `dashboard` | P3 |
| P5 | Assessment suite + AI | 7 weeks | 11 `question-bank`, 12 `test-sessions`, 13 `marks`, 14 `portal` | P1 (P4 for result SMS) |
| P6 | Reports, analytics, exports | 3 weeks | 15 `reports` | P2–P5 (reads everything) |
| P7 | Hardening, scale, GA launch | 4 weeks | cross-cutting | all |

**Total: 41 weeks (~9.5 months) to GA; pilot institute live at week 23.**

```mermaid
gantt
  title Institute-ERP delivery plan (2 devs, start 2026-08-03)
  dateFormat YYYY-MM-DD
  axisFormat %b %y
  section Foundations
    P0 Foundations + offline chassis      :p0, 2026-08-03, 7w
  section Product
    P1 Academic core                      :p1, after p0, 6w
    P2 Fees + receipts + engine skeleton  :p2, after p1, 6w
    P3 Offline hardening + pilot          :p3, after p2, 4w
    Pilot go-live (owner's academy)       :milestone, m1, after p3, 0d
    P4 Notifications GA + dashboard       :p4, after p3, 4w
    P5 Assessment suite + AI              :p5, after p4, 7w
    P6 Reports and exports                :p6, after p5, 3w
  section Launch
    P7 Hardening + scale                  :p7, after p6, 4w
    GA (second institute onboarded)       :milestone, m2, after p7, 0d
```

### 1.3 Phase detail

#### P0 — Foundations, auth, tenancy, offline chassis (7 weeks)

- **Objectives:** every cross-cutting decision in 00-foundations and the sync spec exists as working, tested code before any module is written; one entity syncs end-to-end.
- **In scope:** repo scaffold + `next.config.ts` baseline (ADR-1); canonical `src/` tree with `eslint-plugin-boundaries` enforcement; `src/lib/env.ts`, `errors.ts`, `money.ts`, `dates.ts`, `ids.ts`; Prisma multi-file schema with `institutes`, `institute_settings`, `users`, `number_sequences`, `audit_logs`, all `sync_*` tables; tenant Prisma client extension + RLS policies + `SET LOCAL` helper (ADR-2); Auth.js credentials login, 15-min JWT + rotating refresh, login history, `session_cache` snapshot (sync spec §7); RBAC catalog + `requirePermission` + `forbidden.tsx`/`unauthorized.tsx` (ADR-5); `proxy.ts` (formerly middleware) optimistic redirects + `requestId`; app shell UI per 06 §3/§9/§10 (shadcn baseline set, tokens, sidebar/topbar, theme, cmdk, state components, `manifest.ts`); **full sync chassis** — Dexie `db.ts`/`outbox.ts`/`hlc.ts`/`sync-client.ts`, `register-device`/`push`/`pull`/`bootstrap` Route Handlers, rebase-handler dispatcher, `institute_sync_counters`, Serwist SW + update toast + `SKIP_WAITING` + 426 version gate; platform module minimum (institute CRUD, institute-admin provisioning); CI/CD pipeline including the esbuild SW compile step and testcontainers integration stage.
- **Dependencies:** Supabase, Upstash, Vercel, GitHub accounts provisioned (week 1).
- **Deliverables:** deployed staging app; two seeded institutes; walking skeleton — the `classes` table created/edited offline on one device, synced, pulled by a second device, surviving an SW update mid-queue.
- **Testing focus:** RLS tenant-isolation integration suite (the first CI gate); push idempotency (`(deviceId, mutationId)` replay returns stored result); pull cursor resumption; HLC unit properties; permission-catalog completeness (compile-time + test); money/date lib units.
- **Exit criteria (demo):** login as all four roles across two institutes; a cross-tenant read attempt returns zero rows *and* the RLS test proves the second layer independently; kill the network mid-push, resend blindly, observe identical results; deploy a new build and watch the update toast + version gate behave per sync spec §8.

#### P1 — Academic core (6 weeks)

- **Objectives:** the nouns of the domain exist and the two hard offline merge categories (M and S) are production-real, not skeleton.
- **In scope:** `classes` (sessions/batches, classes, sections, capacity), `subjects` (CRUD, codes, teacher assignment), `students` (admission wizard with offline provisional ref + server `admission_no`, guardians, CNIC/B-Form, enrollment history, search/filter), `teachers` (profiles, salary config, assignments feeding pull-scope buckets), `attendance` (exception-based sheets, one per class-section-batch-day, student + teacher, union merge). Generic `master.update` mutation with field-level LWW + `sync_conflicts` archive (sync spec §6 M). Weekly schedule grids, CSV export, calendar view, leave approval deferred to their 01-overview P1 priorities inside P4/P6 slack.
- **Dependencies:** P0 chassis complete.
- **Deliverables:** a receptionist can run a full admissions day offline; a teacher's pull scope contains exactly their assigned groups.
- **Testing focus:** fast-check property suite for field-level LWW (disjoint concurrent edits both survive; per-field loser archived) and attendance union merge (two offline markers converge to one sheet; present-override propagates); constraint tests for `uq_attendance_sheets_*`; scope-bucket integration tests per role.
- **Exit criteria:** two devices offline: device A edits a student's phone, device B edits the address — both survive sync; both mark the same attendance sheet — union converges, overlap resolved by HLC with loser visible in `sync_conflicts`.

#### P2 — Fees, receipts, expenses core, notification engine skeleton (6 weeks)

- **Objectives:** the highest-priority module (requirements §7) lands complete on the offline chassis; money invariants proven under adversarial replay.
- **In scope:** `fees` — effective-dated fee structures (online-only edit), monthly dues generation cron tick (`generate-monthly-dues`, 09 §5.2), discounts/scholarships (admin approval), fines/late fees, partial + advance payments, **offline collection with `PRV-{deviceCode}-{seq}` provisional receipts and held-duplicate policy** (sync spec §6), receipt PDF (`@react-pdf/renderer`) + offline print CSS, student ledger, outstanding balances, payment void (compensating row, `fees:approve`, online-only); `expenses` core — categories, voucher entry (offline-capable, server `voucher_no`), teacher-salary vouchers; `notifications` **engine skeleton** — `notifications` table, Vercel Cron ticks → QStash delivery pipeline (01-overview D7), provider driver interface with a **log-only dev driver**, fee due-date/overdue reminder selection logic. Real SMS is deliberately P4: the reminder pipeline is testable end-to-end without a paisa of SMS spend, and the aggregator contract (an open commercial question) stops blocking the money module.
- **Dependencies:** P1 (`students` for invoices, `teachers` for salary vouchers).
- **Deliverables:** cash collection works offline with printable provisional receipt; sync mints the official gapless `RCP-` number; cross-device duplicates are held, never numbered.
- **Testing focus:** the **money property suite** (this is the phase's centerpiece): fast-check interleavings of N devices' payment/void mutations must always converge with zero receipt-number gaps, zero double-charges, duplicates held; `SERIALIZABLE` handler tests under concurrent apply; `number_sequences` gaplessness under parallel transactions; ledger-sum invariants in integer paisa.
- **Exit criteria:** two receptionists collect the same student's fee offline on separate devices; after sync, one payment is applied with an official receipt number, the other is `held` with an admin resolution task, and no receipt number was consumed by the held one. Reminder cron tick enqueues correct recipients to the dev driver.

#### P3 — Offline/PWA hardening + pilot go-live (4 weeks)

- **Objectives:** the long tail that makes offline *operable* by non-engineers; first real institute live.
- **In scope:** admin conflict-review screen over `sync_conflicts`; held-payment resolution UI (confirm/void per sync spec §6); dead-letter + `SYNC_SUPERSEDED` replay screens; device dashboard (`sync_devices`, staleness, revocation → remote purge); audited impersonation (ADR-2); PIN-wrapped AES-GCM at-rest crypto + 12 h re-lock; `navigator.storage.persist()` + eviction sentinel + 80% quota warning; capture-only auth grace behavior; unsynced-work badge escalation; install UX + Lighthouse PWA pass; pilot deployment and data seeding for the owner's academy.
- **Dependencies:** P2 (real conflicts to review require real modules).
- **Deliverables:** pilot institute operating daily attendance + fee collection, including deliberately offline days.
- **Testing focus:** Playwright multi-device offline E2E suite becomes the release gate (§2.5); chaos drills — kill network mid-push, revoke a device with a full outbox, force a 426 with queued financial mutations, evict storage on a test profile.
- **Exit criteria:** pilot runs 2 consecutive weeks including ≥3 fully-offline working days with zero data loss; a stranded queue is adopted by an admin with `on_behalf_of` audit rows; a revoked device purges and re-bootstraps cleanly.

#### P4 — Notifications GA, announcements, dashboard (4 weeks)

- **Objectives:** parents actually receive SMS; the owner gets their cockpit.
- **In scope:** concrete Pakistani SMS aggregator adapter behind the driver interface + `/api/v1/webhooks/sms` delivery-status ingestion + Urdu/English templates + per-institute sender config; in-app inbox/bell; Web Push (VAPID, `push_subscriptions`); `announcements` — compose, targeting (all/class/batch/teachers/parents), schedule-at + expiry, approval, SMS fan-out; `dashboard` — role-aware widgets, `'use cache'` + `cacheTag` per widget family with `updateTag` invalidation from Server Actions, offline degraded mode from the local mirror with "as of last sync" badge.
- **Dependencies:** P3 pilot (real recipient data); SMS aggregator contract signed (escalated in Open questions if not).
- **Deliverables:** automated fee reminders reaching real guardian phones with delivery status visible; dashboard within the UI performance budgets of doc 06.
- **Testing focus:** webhook signature verification + idempotent status ingestion; QStash retry/DLQ behavior with a deliberately failing driver; snapshot tests on SMS templates (length/encoding — Urdu is UCS-2, 70 chars/segment, a cost bug waiting to happen); cache invalidation tests (payment recorded → dashboard income widget updates via tag).
- **Exit criteria:** a scheduled announcement sends at the institute-timezone time, expires on date; an SMS delivery failure retries then dead-letters visibly; dashboard renders in degraded offline mode with badge.

#### P5 — Assessment suite + AI (7 weeks)

- **Objectives:** the full test lifecycle — bank → paper → session → marks → report card — plus the AI generation feature per doc 10.
- **In scope:** `question-bank` (MCQ/short/long/TF, difficulty/topic taxonomy, manual paper builder, random blueprint generation, paper PDF + answer key — all online-only per sync spec §10); AI paper generation (`AiPaperService`, model routing, prompt cache layers, validation ladder, `pg_trgm` dedup, review queue, quotas/cost ceilings — doc 10 §2–§8); `test-sessions` (types, assignment, grading-system definitions, publish approval); `marks` (offline per-cell HLC merge keyed `(test_session_id, student_id, subject_id)`, grades, rank, remarks, publish approval, report card PDF); `portal` (teacher surface composing 5/11/12/13, salary slips pull-only mirror).
- **Dependencies:** P1 (subjects/classes); P4 only for result-publication SMS.
- **Deliverables:** a teacher generates an AI-drafted paper, reviews/edits, prints with answer key; enters marks offline; admin publishes; report cards render.
- **Testing focus:** marks merge property tests (same suite shape as attendance); AI output Zod-validation ladder tests with recorded fixtures (no live API in CI; one nightly smoke against the real API with `claude-haiku-4-5` to keep cost trivial); quota/ceiling enforcement tests; PDF snapshot tests for papers and report cards.
- **Exit criteria:** two teachers enter marks for different subjects of the same session offline and converge; AI draft with a failed refine repairs or falls back to the random generator (doc 10 fallback), never persisting unvalidated output.

#### P6 — Reports, analytics, exports (3 weeks)

- **Objectives:** the read-everything module; exports that respect serverless limits.
- **In scope:** `reports` — student, attendance, fee, expense, teacher, revenue, P&L, admission, test reports, top students, defaulters; streamed PDF/Excel/CSV from Route Handlers under `/api/v1/exports/` with URL-filter WYSIWYG (06 §7); deferred P1 items from earlier phases (CSV exports, calendar views, monthly summaries) close out here.
- **Dependencies:** all writing modules.
- **Deliverables:** every requirements-§13 report exportable in all three formats.
- **Testing focus:** export memory/time profiling against Vercel function limits with 5,000-student synthetic data; report-total reconciliation tests (P&L totals must equal ledger sums computed independently in SQL).
- **Exit criteria:** full-year defaulter report for a 5,000-student synthetic institute streams to Excel without exceeding function memory; P&L reconciles to the paisa.
- 
#### P7 — Hardening, scale, GA (4 weeks)

- **Objectives:** production confidence; second institute onboarded (true multi-tenant proof).
- **In scope:** k6 performance pass to targets (§2.6); ZAP baseline + OWASP checklist closure; backup/restore drill (Supabase PITR restore into a scratch project, app pointed at it, verified); retention jobs (sessions, login history, sync log compaction + `epoch` bump drill); rate-limit tuning; runbooks (device revocation, dead-letter replay, held-payment ops, impersonation policy); onboarding playbook + second institute onboarded end-to-end by the owner without developer hand-holding.
- **Deliverables:** GA. Exit criteria: k6 thresholds green; ZAP baseline no medium+ findings unresolved; restore drill < 2 h to verified app; second institute live with zero code changes.

---

## 2. Testing strategy

### 2.1 The pyramid and its ratios

Target distribution by test count: **~70% unit · ~20% integration · ~10% E2E**. The inversion risk here is specific: offline sync tempts you to test everything through slow E2E multi-device flows. We resist by making the sync engine's core (merge functions, HLC, outbox reducers, rebase handlers) *pure or nearly pure* so its correctness burden sits in fast unit/property tests, reserving E2E for wiring and UX truth.

**Coverage policy — floors per area, no global vanity number:**

| Area | Line coverage floor | Rationale |
|---|---|---|
| `src/lib/` (money, dates, hlc, ids, errors, permissions) | 95% | Pure, cheap to cover, catastrophic to get wrong |
| `src/server/services/` incl. `sync/handlers/` | 90% | The single apply path for all writes |
| `src/offline/` (outbox, sync-client reducers) | 90% | The other half of the distributed system |
| `src/features/*/actions.ts` + `schemas.ts` | 80% | Envelope + validation logic |
| UI components | no floor; behavior-tested selectively | Coverage theater otherwise |

Enforced via `@vitest/coverage-v8` per-directory thresholds plus an 80% changed-lines gate on every PR.

### 2.2 Unit — Vitest

Two Vitest projects in one config: `node` environment for lib/services/offline logic, `jsdom` for components (`@testing-library/react` + `user-event`). Dexie code runs against **`fake-indexeddb`** so outbox enqueue/prune/namespace logic is unit-testable without a browser. Priority targets: paisa arithmetic and half-up rounding (ADR-7); civil-date logic and institute-timezone "today" resolution (ADR-8); HLC generation/clamping; permission catalog completeness (a test asserts every ADR-10 module × 4 roles has an explicit matrix entry — plus the compile-time check); Zod schemas (valid/invalid/boundary fixtures shared with integration tests); provisional receipt formatting; error-code retryable/terminal classification. Client fetch behavior is mocked with `msw` — never hand-rolled fetch stubs.

### 2.3 Integration — ephemeral Postgres via Testcontainers

`@testcontainers/postgresql` boots a disposable Postgres per CI run (same major version as Supabase); real Prisma migrations apply; tests run as the **non-BYPASSRLS app role**, never the superuser. Suites:

- **Tenancy/RLS (`rls.spec.ts`, the first gate ever written):** with `SET LOCAL app.institute_id` for tenant A, every tenant table returns zero tenant-B rows even when the Prisma extension filter is deliberately bypassed with raw SQL — proving the layers are independent (ADR-2).
- **Service + repository:** payment recording (receipt allocation + payment insert + audit row in one transaction — assert all-or-nothing under injected failure); `number_sequences` gaplessness under 20 parallel transactions; soft-delete partial-unique behavior; attendance natural-key upsert under concurrency; `DELETE` grant absence on `fee_payments`/`expense_vouchers` (ADR-6).
- **Sync protocol:** push FIFO + gap → `409 { expected }`; idempotent replay returns byte-identical stored results (same receipt number); deterministic rejection advances watermark + dead-letters + parks dependents; pull pagination + cursor semantics; scope buckets per role; `scopeVersion`/`epoch` reset flows; op-schema up-converters.

### 2.4 Sync replay property tests — fast-check

The highest-value suite in the codebase. Model: generate N virtual devices, a random schedule of semantic mutations (payments, voids, `master.update` field edits, attendance sheets, marks cells) with randomized HLC clock skew within and beyond the ±5 min clamp, random network partitions, duplicated/reordered/interrupted pushes. Replay against a real Testcontainers Postgres through the real rebase handlers. Invariants asserted after quiescence:

1. **Convergence:** final server state is independent of arrival order (compare across shuffled schedules of the same mutation set).
2. **Money:** no receipt-number gaps; no duplicate charges; every cross-device duplicate is `held` and unnumbered; ledger sum = Σ applied payments − Σ voids, exactly, in paisa.
3. **Field LWW:** disjoint concurrent edits both survive; every dropped value has a `sync_conflicts` row.
4. **Attendance/marks:** exactly one sheet per natural key; entry set = union of exception sets with per-entry HLC winners.
5. **Idempotency:** replaying the entire mutation log a second time changes nothing.

Failures shrink to minimal counterexamples — this is how we find the interleaving no human writes as an example test. This suite is a merge gate from P2 onward and runs nightly with a larger `numRuns`.

### 2.5 E2E — Playwright

Chromium projects with service worker enabled. Offline is emulated with `context.setOffline(true)` plus route interception for the SW-bypassed sync endpoints. **Multi-device conflict scenarios use two isolated browser contexts against one server** — the pyramid's apex, kept to ~15 scenarios:

- Offline fee collection → provisional receipt visible/printable → reconnect → official number replaces provisional in ledger and reprint.
- Two contexts collect the same fee offline → one applied, one held → admin resolves via the review UI.
- Two contexts mark the same attendance sheet offline → converged union, conflict row visible.
- SW update mid-queue: toast → accept → flush → reload; 426 version-gate freeze-and-migrate flow.
- Capture-only grace: expired snapshot still queues a payment behind the re-login banner.
- Auth/RBAC walk: each role sees exactly its ADR-5 surface; `forbidden.tsx` renders on a direct URL hit.
- `@axe-core/playwright` checks on every smoke-flow page (06 §11).

E2E runs against a production build (`next build`) with the CI-compiled SW, never dev mode.

### 2.6 Performance — k6

k6 (external Grafana binary in CI, not an npm dep; scripts in `tests/perf/`). Scenarios and thresholds, run against staging with 5,000-student synthetic data: `POST /api/v1/sync/pull` p95 < 400 ms at 50 concurrent devices per institute; push batch (200 mutations) p95 < 3 s; bootstrap full snapshot < 60 s over a throttled 3G profile; dashboard RSC TTFB p95 < 800 ms warm cache; export endpoints complete within Vercel function limits. Run at P3 exit (pilot gate), P6, and P7; regressions >20% fail the pipeline.

### 2.7 Security testing

- **Dependency hygiene:** `pnpm audit` + `osv-scanner` on every PR; `gitleaks` secret scanning; Renovate security PRs auto-raised (§3.1).
- **OWASP ZAP baseline** scan against the staging deployment weekly and at each phase exit; medium+ findings block release.
- **RLS tests** (§2.3) are the standing SQLi/tenant-bleed regression net; additionally a quarterly manual attempt to bypass tenancy via Server Actions with forged institute ids (they are publicly reachable POSTs — the DAL re-check is the control under test, per nextjs16-brief §14).
- Rate-limit assertions on auth + sync endpoints; webhook signature-verification negative tests; a checklist audit of cookies/headers/CSP at P7.

---

## 3. Suggested npm packages (consolidated)

Single authoritative table; other docs' adoptions are reproduced here verbatim. Anything not listed requires a PR touching this file.

| Package | Purpose | Area |
|---|---|---|
| `next` (16.2.x) | Framework — App Router, cacheComponents, proxy | Core |
| `react` / `react-dom` (19.2) | UI runtime | Core |
| `typescript` | Strict TS | Core (dev) |
| `zod` | Validation at every boundary (ADR-9), env, AI output | Core |
| `uuid` | UUIDv7 (`v7()`) client + server id generation (ADR-3) | Core |
| `server-only` | Poison-pill import for `src/server/**` | Core |
| `prisma` / `@prisma/client` | ORM, multi-file schema, tenant client extension | Data |
| `next-auth` (v5, Auth.js) | Credentials auth, JWT + rotating refresh | Auth |
| `@node-rs/argon2` | argon2id password hashing, prebuilt binaries (04 §1.1) | Auth |
| `@zxcvbn-ts/core` | Password-strength gate at set/reset, score ≥ 3 (04 §1.1) | Auth |
| `@upstash/redis` / `@upstash/ratelimit` | Rate limits, per-device push lock, aggregate cache | Infra |
| `@upstash/qstash` | Delivery queue + DLQ under the hybrid model — Vercel Cron is the schedule, QStash the delivery (01 D7; 09 §5) | Infra |
| `@supabase/supabase-js` | Storage (photos, docs, attachments) signed uploads | Infra |
| `dexie` / `dexie-react-hooks` | IndexedDB mirror + `useLiveQuery` (sync spec §2) | Offline |
| `serwist` | Service worker core, compiled by esbuild in CI (sync spec §8) | Offline |
| `@serwist/build` | `injectManifest` precache injection in `scripts/build-sw.mjs` (05 §1.3) | Build (dev) |
| `web-push` | VAPID Web Push sending | Notifications |
| `twilio` | Fallback SMS adapter — dev, non-PK, gateway continuity (09 §4.3) | Notifications |
| `@anthropic-ai/sdk` | Claude calls in `AiPaperService` (doc 10 §2) | AI |
| `@react-pdf/renderer` | Server PDFs: receipts, report cards, papers | Documents |
| `exceljs` | Excel exports (SheetJS rejected on licensing) | Documents |
| `sanitize-html` | Server-side sanitization of rich-text question bodies (08 §4.1) | Documents |
| `playwright-core` / `@sparticuz/chromium` | Named escape hatch for Urdu-Nastaliq PDF templates, gated on the CI golden test (03 §9.2, 08 §0.3) — *see note* | Documents |
| `@tanstack/react-query` | Server-state for online-only screens (06 §6) | Frontend |
| `@tanstack/react-table` / `@tanstack/react-virtual` | Headless tables + local-list virtualization | Frontend |
| `react-hook-form` / `@hookform/resolvers` | Forms + `zodResolver` (one schema, two parses) | Frontend |
| `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react`, `cmdk`, `sonner`, `next-themes`, `react-day-picker` | shadcn/ui vendored-component runtime deps (06 §3) | Frontend |
| `tailwindcss` v4 | Styling | Frontend (dev) |
| `recharts` | Charts via shadcn `chart.tsx` wrappers, lazy-loaded | Frontend |
| `nuqs` | URL state (filters, tabs, wizard step) | Frontend |
| `zustand` | The single `ui-store` (06 §6.3) | Frontend |
| `date-fns` v4 | UI date math over civil-date strings (ADR-8) | Frontend |
| `pino` | Structured server logs keyed by `requestId` | Observability |
| `@sentry/nextjs` | Error tracking, source maps, release tagging | Observability |
| `@vercel/otel` | OpenTelemetry via `instrumentation.ts` | Observability |
| `vitest` / `@vitest/coverage-v8` | Unit tests + coverage floors | Test (dev) |
| `@testing-library/react` / `@testing-library/user-event` / `jsdom` | Component tests | Test (dev) |
| `fake-indexeddb` | Dexie/outbox unit tests without a browser | Test (dev) |
| `@testcontainers/postgresql` | Ephemeral Postgres integration suites | Test (dev) |
| `fast-check` | Sync replay property tests (§2.4) | Test (dev) |
| `@playwright/test` / `@axe-core/playwright` | E2E + offline emulation + a11y | Test (dev) |
| `msw` | HTTP mocking in unit/component tests | Test (dev) |
| `eslint`, `typescript-eslint`, `eslint-plugin-boundaries`, `eslint-plugin-jsx-a11y`, `@tanstack/eslint-plugin-query` | Flat-config lint: module boundaries, a11y, query keys | Quality (dev) |
| `prettier` / `prettier-plugin-tailwindcss` | Formatting | Quality (dev) |
| `esbuild` | SW compile step in CI (no Turbopack SW plugin) | Build (dev) |
| `tsx` | Seed scripts, one-off ops scripts | Build (dev) |
| `@faker-js/faker` | Deterministic-seed synthetic data (5,000-student fixtures) | Build (dev) |
| `shadcn` | Component vendoring CLI | Build (dev) |
| `husky` / `lint-staged` | Pre-commit typecheck-lite + lint on staged files | Quality (dev) |

**Escape-hatch note:** the 03-vs-08 PDF/CSV conflict is resolved — 08 §0.3 is aligned to 03 §9.2. `@react-pdf/renderer` is the single PDF engine for all documents including question papers; CSV exports are a hand-rolled RFC-4180 streaming writer (`csv-stringify` rejected — a dependency for a solved problem). The `playwright-core`/`@sparticuz/chromium` pair is admitted **only** as the named escape hatch: it activates solely if 03 §9.2's CI golden-sample test for Urdu Nastaliq shaping fails visual review, moving the affected templates to one isolated Chromium route (a template swap, not an architecture change; risk R5 and this table are amended in the same PR).

**External (non-npm) tools:** k6 (Grafana binary, Docker in CI), OWASP ZAP (Docker), `osv-scanner`, `gitleaks`.

### 3.1 Version pinning and Renovate policy

- **Exact pins** for all dependencies (`save-exact=true` in `.npmrc`); pnpm with a committed lockfile; CI installs with `--frozen-lockfile`.
- **Renovate:** weekly schedule; minor/patch grouped into one batched PR per area (frontend / server / test); majors as individual PRs requiring manual review + changelog read; `vulnerabilityAlerts` PRs raised immediately and merged out-of-band.
- **Fleet-coupled packages get special treatment:** `next`, `react`, `dexie`, `serwist`, `prisma`, `next-auth` upgrades change the client bundle and/or local schema and are therefore *offline-fleet events*. They upgrade only at phase boundaries, follow the sync spec §8 expand/contract + `MIN_CLIENT_SCHEMA` discipline, and require the multi-device Playwright suite plus the fast-check replay suite green before merge. A Renovate `packageRules` entry pins these to `"schedule": ["on the first day of the month"]` with `automerge: false`.
- No dependency merges while a `MIN_CLIENT_SCHEMA` raise is in its 14-day fleet-confirmation window.

---

## 4. Risks and mitigation

| # | Risk | Likelihood | Impact | Mitigation | Early-warning signal |
|---|---|---|---|---|---|
| R1 | **Sync complexity underestimated** — engine work swallows P0/P1 | High | High | Chassis-first P0 with a walking skeleton; sync spec is frozen before code; property suite finds interleaving bugs early instead of in the pilot; scope valve = defer P1's calendar/schedule extras, never sync features | P0 exceeds week 5 without the skeleton syncing; rebase handlers accumulating `TODO` around conflict paths |
| R2 | **Double-charging bug** in payment replay | Medium | Critical | Append-only category F, `(deviceId, mutationId)` idempotency, `SERIALIZABLE` handlers, held-duplicate policy, §2.4 money invariants as a merge gate; payment code changes require both devs' review | Any §2.4 invariant failure; a `sync_mutations` `applied` row pair sharing `args.paymentId`; pilot cash reconciliation mismatch |
| R3 | **SMS cost blowout** (retries, Urdu UCS-2 segmentation, targeting bugs) | Medium | Medium | Per-institute monthly SMS budget counter with hard stop + admin alert at 80%; template segment-count snapshot tests; QStash DLQ instead of infinite retries; dev driver until P4 | Daily send count > 3× student count; segment count per message > 2 in template tests |
| R4 | **Device clock skew** corrupting merge order | High | Medium | Ordering never uses wall clocks (device sequence, `row_version`, server apply time); HLC clamped ±5 min at apply; >24 h drift → `SYNC_CLOCK_SKEW` UX; financial dates use server clock (sync spec §9) | `sync_conflicts` rows where losing/winning HLC physical gap > 10 min; clock-skew error rate in logs |
| R5 | **Vercel serverless limits** break PDF/Excel exports | Medium | Medium | Pure-JS `@react-pdf/renderer` (no Chromium); streamed Route Handler exports; P6 profiling on 5,000-student fixtures; fallback = chunked export or a dedicated export worker (Supabase Edge Function / small Fly worker) behind the same endpoint | Export p95 duration > 60% of function timeout in k6; memory > 70% of limit |
| R6 | **Supabase vendor lock-in** | Low | Medium | Plain Postgres features only (RLS, `pg_trgm` — both portable); Prisma migrations are the schema source of truth; Storage behind a thin adapter; ADR-2's per-institute `database_url` escape hatch doubles as a provider escape hatch | Any feature proposal using Supabase-proprietary APIs (Realtime, GoTrue) outside the adapter |
| R7 | **Solo-dev bus factor** | High | High | This doc set is the knowledge base; runbooks at P7; every phase demo recorded; second developer rotates across modules rather than owning a silo; infra-as-config (vercel.json, Renovate, CI) in-repo | One dev is sole author of >80% of `src/server/services/sync/` commits over a phase |
| R8 | **Scope creep** (owner requests mid-phase) | High | High | Phase exit criteria are the contract; new asks enter a parking lot triaged at phase retros; P1/P2-priority deferrals have named landing phases so "later" is credible; the 19-deliverable requirements doc is the scope boundary | Phase demo slips >1 week twice; parking lot bypassed twice in a sprint |
| R9 | **Stale offline clients** break protocol after deploys | Medium | High | Version gate (426), server up-converters for last 2 `opSchema` generations ≥30 days, `MIN_CLIENT_SCHEMA` raised only after 14 days + fleet confirmation via `sync_devices` telemetry (sync spec §8) | `sync_devices.client_schema_version` histogram shows laggards near the raise date; `SYNC_SUPERSEDED` dead letters > 0 |
| R10 | **Data loss on device** (eviction, theft, damage) before sync | Medium | High | `storage.persist()`, aggressive sync loop (5 s debounce) keeps the at-risk window minutes wide, unsynced badge escalation, admin staleness dashboard, provisional slips reconcilable by QR, remote revoke (sync spec §9) | Devices with `last_seen_at` > 24 h and non-zero expected activity; storage-quota warnings in telemetry |
| R11 | **AI hallucinated/wrong questions** reach students | Medium | Medium | Doc 10 validation ladder (structured outputs + Zod + refines), trigram dedup, mandatory teacher review queue — nothing persists unreviewed; `source='ai'` provenance; random-generator fallback | Review-queue rejection rate > 30%; teacher edits touching correctness (not style) trending up |
| R12 | **DB/Dexie migration breaks the offline fleet** | Medium | Critical | Expand/contract only; outbox never rewritten client-side (G2); Dexie mirror drop-and-re-bootstrap as the default local migration; staging fleet of 3 stale test devices replayed against every release candidate | Dead letters spike post-deploy; bootstrap traffic spike without an `epoch` bump |
| R13 | **Anthropic cost overrun** | Low | Medium | Per-institute quotas + `$25` cost ceiling (doc 10 §8), Batches for bulk, prompt-cache layering, Haiku for classification; monthly `ai_usage_monthly` review | Cost per paper > 2× the doc 10 envelope; cache-read ratio < 50% on interactive runs |
| R14 | **Postgres connection exhaustion** from serverless fan-out | Medium | High | Supabase transaction-mode pooler (PgBouncer) — safe because tenancy uses transaction-scoped `SET LOCAL` (ADR-2); Prisma `connection_limit` tuned per env; k6 concurrency tests at P3/P7 | `too many connections` in logs; pool saturation > 70% in Supabase metrics |
| R15 | **RLS/GUC misconfiguration** leaks across tenants under pooling | Low | Critical | GUC is `SET LOCAL` (transaction-scoped) only — a lint rule bans session-level `SET app.institute_id`; §2.3 RLS suite runs on every PR; quarterly forged-tenant-id pen test | Any RLS test flake (treat as P0 incident, never re-run-to-green) |
| R16 | **Serwist/esbuild SW pipeline fragility** (no Turbopack plugin) | Medium | Medium | SW compile is an explicit CI step with its own smoke test (precache manifest non-empty, sync routes absent from routing rules); update-flow E2E in every release run | SW build warnings in CI; update-toast E2E failure |

---

## 5. Future improvements (post-GA backlog, in rough value order)

1. **Parent/student portal** — read-only fee ledger, attendance, results; new `parent` role (the ADR-5 catalog's string format is forward-compatible; this is the trigger for revisiting DB-driven roles). Pull-scope bucket per guardian; no offline write surface.
2. **WhatsApp Business API** — a second driver behind the existing SMS adapter interface; template pre-approval workflow; richer receipts (PDF attachment). Likely cheaper per message than SMS in PK and read-receipted.
3. **Online payments** — local PK gateways (JazzCash, Easypaisa via 1Link/Kuickpay aggregation, PayFast.pk). Server-initiated payment intents reconcile into the same append-only `fee_payments` stream with `method='online'`; webhook ingestion mirrors the SMS webhook pattern. Never offline.
4. **Biometric attendance** — ZKTeco-class devices pushing to a Route Handler; maps onto the existing attendance-sheet upsert as another writer with its own device identity.
5. **LMS features** — homework, learning materials, lesson plans; builds on Storage + announcements targeting; explicitly out of the current data model.
6. **Mobile wrapper via Capacitor** — the PWA ships as-is inside a shell for Play Store distribution and better background-sync/push on Android; the Dexie/outbox layer is unchanged, which is the payoff of not choosing SQLite-wasm.
7. **Urdu UI localization** — adopt `next-intl` message catalogs; 06 §4 already bought RTL readiness. The expensive part is string extraction across 15 modules — schedule as its own mini-phase, not a side quest.
8. **Answer-sheet OCR grading and report-card remarks drafting** — pre-scoped in doc 10 §10; each requires its own ADR (the remarks feature touches the PII-exclusion rule).
9. **Multi-branch group features** — the model is already decided: a branch **is** a separate institute grouped by `academy_groups`, with `branch_id`-everywhere explicitly rejected and consolidated reporting solved by group-scoped read composition over the owner's memberships (11-deployment-scaling §8.6). The backlog here is the genuine extensions on top of that model: shared student records / cross-branch transfers, group-level billing, and richer consolidated group dashboards — none of which reopen the tenancy decision.

---

## 6. Best-practices summary (binding)

1. Every tenant-table query flows through the Prisma tenant extension; RLS with `SET LOCAL` is the independent second layer — neither is optional (ADR-2).
2. All PKs are client-generated UUIDv7 via `uuid.v7()`; no DB defaults; business numbers are server-allocated, ever (ADR-3, sync spec §6).
3. Money is integer paisa in `BIGINT` end-to-end; formatting only in `src/lib/money.ts`; ledger corrections are compensating rows, never edits or deletes (ADR-6/7).
4. Calendar facts are `DATE`; instants are UTC `timestamptz`; "today" resolves in the institute's IANA timezone, server-side (ADR-8).
5. Zod parses at every boundary — Server Actions, Route Handlers, sync payloads, env, webhooks, AI output; the client parse is UX, the server parse is the contract (ADR-9).
6. Server Actions return `{ ok } | { ok: false, error }` unions with machine-readable codes distinguishing retryable from terminal — the offline replayer depends on this (ADR-9).
7. Every mutation re-checks authz in the DAL/services — `proxy.ts` redirects are optimistic UX only, because Server Actions are publicly reachable POSTs (ADR-5, nextjs16-brief §8/§14).
8. One apply path: online Server Actions and sync rebase handlers call the same service functions, which write audit rows in the same transaction and bump `row_version` (sync spec §3.1, ADR-6).
9. Offline screens read Dexie via `useLiveQuery` exclusively; online-only screens use RSC/DAL + React Query; no screen mixes the two read paths (sync spec §2, 06 §6).
10. The outbox is never rewritten client-side; the server owns intent interpretation via up-converters; deploys follow expand/contract + the 14-day `MIN_CLIENT_SCHEMA` discipline (sync spec §8).
11. `'use cache'` + `cacheLife`/`cacheTag` with `updateTag` in Server Actions and `revalidateTag(tag, 'max')` elsewhere; cached scopes never touch `cookies()`/`headers()`; sync endpoints are never cached (ADR-1, sync spec §5).
12. Feature modules import `lib` and `server`, never each other's internals — `eslint-plugin-boundaries` enforces it in CI (ADR-1).
13. Permission catalog lives in code, assembled from feature `permissions.ts`; adding a module without a matrix entry fails the build and a test (ADR-5).
14. Nothing AI-generated persists without teacher review; provenance (`source='ai'`) is recorded; quotas and cost ceilings are hard stops (doc 10).
15. Every write is audited with `request_id`, `source: 'online'|'sync'`, and `on_behalf_of` under impersonation; `audit_logs` is append-only (ADR-6).
16. Property-based replay tests are a merge gate for any change touching money, attendance, marks, or the sync engine (§2.4).
17. Exact-pinned dependencies; fleet-coupled packages upgrade only at phase boundaries under the sync deploy discipline (§3.1).
18. Conflicts, held payments, and dead letters are always visible and owned in admin UIs — quarantined, never silently dropped (sync spec §6/§8).
19. Test data is deterministic faker seed at realistic scale (5,000 students) so performance regressions surface in CI, not in production.
20. Amendments to foundations or the sync spec update all affected docs in the same PR (00-foundations amendment process).

---

## 7. Final implementation sequence

Single ordered checklist, `pnpm create` → production. Each step cites its governing source. Phase boundaries marked for orientation; steps within a phase may interleave between two developers, but a step must not start before every step it depends on is merged.

**P0 — Foundations**

1. `pnpm create next-app@latest institute-erp` — TypeScript strict, App Router, `src/` dir, Tailwind v4 (ADR-1).
2. Commit `next.config.ts` baseline: `cacheComponents: true`, `typedRoutes: true`, `reactCompiler: true`, `experimental.authInterrupts: true`, `images.remotePatterns` (ADR-1; nextjs16-brief).
3. `.npmrc` `save-exact=true`, pnpm lockfile, Renovate config with fleet-coupled `packageRules` (this doc §3.1).
4. Scaffold the canonical tree verbatim — `src/app`, `src/features`, `src/server`, `src/lib`, `src/offline`, `prisma/schema/` (ADR-1 tree).
5. ESLint flat config: `typescript-eslint`, `eslint-plugin-boundaries` module rules, `jsx-a11y`, `@tanstack/eslint-plugin-query`; Prettier + tailwind plugin (ADR-1; 06 §6.2).
6. `src/lib/env.ts` — Zod-validated env, fail-fast at boot (ADR-9).
7. Provision Supabase (Postgres + Storage, non-BYPASSRLS app role, transaction-mode pooler), Upstash Redis + QStash, Vercel project + env vars (01-overview §3; deployment architecture doc).
8. Prisma multi-file schema, base models: `institutes`, `institute_settings`, `users`, `number_sequences`, `audit_logs` with ADR-4 naming and ADR-6 columns (`version`, timestamps, actors) (database schema doc; ADR-3/4/6).
9. Add sync columns and tables: `row_version`, `hlc`, `field_hlc`, `sync_devices`, `sync_mutations`, `sync_conflicts`, `sync_dead_letters`, `sync_scope_versions`, `institute_sync_counters` (sync spec §3).
10. Prisma client factory + tenant extension injecting `institute_id` and the soft-delete filter (ADR-2, ADR-6).
11. RLS migration: enable RLS on all tenant tables, `current_setting('app.institute_id')` policies, `SET LOCAL` transaction helper in `src/server/db/` (ADR-2).
12. Testcontainers integration rig running real migrations; write `rls.spec.ts` tenant-isolation suite — first CI gate (this doc §2.3).
13. `src/lib/errors.ts` (`AppError`, envelope, code registry) + `requestId` generation in `proxy.ts` (formerly middleware) with async-context propagation (ADR-9).
14. Auth.js: credentials provider, 15-min access JWT + rotating refresh (30-day absolute), session management, `login_history` (requirements §Auth; sync spec §7; auth architecture doc).
15. RBAC: `src/lib/permissions/` catalog assembled from feature `permissions.ts`, `requirePermission(ctx, …)`, `forbidden.tsx`/`unauthorized.tsx` (ADR-5).
16. `proxy.ts` optimistic redirect matrix per route group `(auth)/(platform)/(institute)` (ADR-1; nextjs16-brief §1).
17. App shell: shadcn baseline install into `src/components/ui`, tokens, sidebar/topbar, `next-themes`, cmdk palette, loading/empty/error/skeleton states, `manifest.ts` (06 §3, §9, §10).
18. GitHub Actions: typecheck → lint → unit → integration (testcontainers) → build; plus the esbuild SW compile step with its smoke test (this doc §2; sync spec §8).
19. `src/lib/` core utilities with 95%-covered unit suites: `money.ts`, `dates.ts`, `ids.ts` (ADR-7/8/3; this doc §2.2).
20. Dexie `db.ts`: mirror tables (Postgres-named), `outbox`, `sync_state`, `session_cache`, userId namespacing (sync spec §2, §3.3).
21. `hlc.ts` with clamping rules + unit properties (sync spec §3.1, §9).
22. Outbox enqueue + optimistic `_pending` row in one Dexie transaction; schema-valid-only enqueue rule (sync spec §5; 06 §5).
23. Route Handlers `register-device`/`push`/`pull`/`bootstrap` with Zod parsing, JWT-in-header auth re-verified in DAL, `@upstash/ratelimit` + per-device push lock (sync spec §5; API architecture doc).
24. `institute_sync_counters` bump wired into the services layer so *every* write allocates `row_version` (sync spec §3.1).
25. Rebase-handler dispatcher in `src/server/services/sync/handlers/`, `(deviceId, mutationId)` idempotency, watermark/dead-letter/parking semantics, `audit_logs` with `source:'sync'` (sync spec §5).
26. Client sync loop: push-then-pull triggers, Web Locks mutex, cursor-in-one-transaction pull apply (sync spec §5).
27. Serwist `src/offline/sw.ts`: precache shell, CacheFirst hashed assets, offline fallback document, network-only `/api/v1/sync/*`; update toast + `SKIP_WAITING`; 426 version gate client behavior (sync spec §8).
28. `session_cache` snapshot on refresh + 14-day grace + capture-only mode scaffolding (sync spec §7).
29. Platform module: institute CRUD + institute-admin provisioning under `(platform)` (ADR-2; 01-overview phase-0 table).
30. **Walking skeleton:** `classes` entity synced end-to-end across two devices, surviving an SW update — P0 exit demo (this doc §1.3).

**P1 — Academic core**

31. `classes` module complete: sessions/batches, classes, sections, capacity (module 1; 01-overview §2).
32. `subjects`: CRUD, codes, subject↔class mapping, teacher-subject assignment feeding `teacher_assignments` (module 2).
33. `students`: admission wizard (offline provisional ref → server `admission_no`), guardians, enrollment history, search/filter, virtualized local lists (module 3; ADR-3; sync spec §6; 06 §7).
34. `teachers`: profiles, salary config, assignments; pull-scope buckets verified per role (module 4; sync spec §5 scope table).
35. Generic `master.update` mutation: whitelisted table+field map, `field_hlc` LWW, `sync_conflicts` archive (sync spec §6 M).
36. `attendance`: sheets + entries with natural-key constraints, exception-based UI, union-merge handler, teacher attendance (module 5; sync spec §6 S).
37. fast-check property suites for LWW + attendance merge wired as merge gates (this doc §2.4).

**P2 — Fees + engine skeleton**

38. Fee structures (effective-dated, online-only edit) + monthly dues generation cron tick (`GET /api/v1/cron/generate-monthly-dues`, 09 §5.2) (module 6; sync spec §4 R; 01-overview D7).
39. `fees.recordPayment` rebase handler: `SERIALIZABLE`, receipt allocation from `number_sequences`, provisional `PRV-` numbering, held-duplicate detection (sync spec §6).
40. Receipt PDF via `@react-pdf/renderer` + offline print CSS for provisional slips (01-overview §6; 06 print rules).
41. Ledger, partial/advance payments, discounts/fines with admin approval, payment void as compensating row (module 6; ADR-5/6).
42. `expenses` core: categories, offline voucher entry with server `voucher_no`, teacher-salary vouchers (module 7).
43. Notification engine skeleton: `notifications` table, Vercel Cron ticks → QStash → signed delivery handler, driver interface + log driver, fee-reminder selection (module 8; 01-overview D7; notification architecture doc).
44. Money property suite (double-charge, gaplessness, held policy) green and gating (this doc §2.4).

**P3 — Hardening + pilot**

45. Admin surfaces: conflict review, held-payment resolution, dead-letter/`SYNC_SUPERSEDED` replay (sync spec §6/§8).
46. Device dashboard + revocation purge flow + audited impersonation with `on_behalf_of` (ADR-2; sync spec §9).
47. At-rest crypto: PIN-wrapped AES-GCM for sensitive Dexie columns, 12 h re-lock; `storage.persist()` + eviction sentinel (sync spec §7, §9).
48. Playwright multi-device offline E2E suite + axe checks as release gate (this doc §2.5).
49. k6 baseline run; pilot deployment, real-data seeding, 2-week bake at the owner's academy — **pilot go-live** (this doc §1.3 P3 exit).

**P4 — Notifications GA + dashboard**

50. PK SMS aggregator adapter + `/api/v1/webhooks/sms` status ingestion + Urdu/English templates with segment-count tests (module 8; 01-overview D7).
51. In-app inbox/bell + Web Push (`web-push`, VAPID, `push_subscriptions`) (module 8).
52. `announcements`: targeting, schedule/expiry, approval, SMS fan-out (module 10).
53. `dashboard`: role-aware widgets, `'use cache'` + `cacheTag` per widget family, `updateTag` on mutation, offline degraded mode with "as of last sync" badge (module 9; ADR-1 caching; sync spec §10).

**P5 — Assessment + AI**

54. `question-bank`: CRUD, taxonomy, manual + random blueprint papers, paper PDF + answer key (module 11).
55. AI generation: `AiPaperService`, model routing constants, prompt-cache layers, structured outputs + Zod ladder, `pg_trgm` dedup, review queue, quotas/ceilings + `ai_usage_monthly` (doc 10 §2–§8).
56. `test-sessions`: types, assignment, grading systems, publish approval (module 12).
57. `marks`: offline per-cell merge, grades/rank, publish approval, report-card PDF, result history (module 13; sync spec §6 S).
58. `portal`: teacher dashboard composing attendance/tests/marks + salary slips mirror (module 14).

**P6–P7 — Reports, hardening, GA**

59. `reports`: full report library + streamed PDF/Excel/CSV exports under `/api/v1/exports/` profiled against 5,000-student fixtures (module 15; this doc §2.6).
60. GA gauntlet: k6 thresholds, ZAP baseline closure, backup/restore drill, retention jobs + `epoch` compaction drill, runbooks, second institute onboarded — launch review against every phase's exit criteria (this doc §1.3, §2.6, §2.7).

---

## Open questions

1. **SMS aggregator selection deadline.** P4 needs a signed contract with a Pakistani aggregator (branded sender ID lead times can be 2–4 weeks). Decision needed by end of P2 or P4 slips. (Carried from 01-overview's open questions; this doc adds the deadline.)
2. **Pilot compensation for risk.** The pilot institute (owner's academy) runs P3 builds with real cash collection. Recommend a parallel paper-receipt book for the first two weeks as a manual reconciliation control — owner to confirm operational appetite.
3. **Solo-dev contingency.** If the second developer is not secured by P0 start, the ×1.6 factor puts GA at ~66 weeks. Owner should decide whether to cut P5 AI scope (ship random-blueprint papers only at GA) to pull that back under a year.
4. **Urdu localization timing.** 06-frontend-ui flags that adopting `next-intl` before module 5 is dramatically cheaper than retrofitting. That conflicts with keeping P1 lean. Current plan defers it to post-GA (this doc §5.7) — owner should confirm Urdu UI is not a v1 commercial requirement, otherwise insert a 1-week extraction step into P1.
5. **k6 target ratification.** The §2.6 thresholds (pull p95 < 400 ms, etc.) are engineering estimates; they should be re-baselined against pilot telemetry at P3 exit and formally adopted or amended here.
6. **PDF/CSV engine reconciliation (03 vs 08) — RESOLVED.** 08 §0.3 is aligned to 03 §9.2: `@react-pdf/renderer` is the single PDF engine (question papers included), CSV is hand-rolled RFC-4180 streaming (`csv-stringify` rejected and removed from the §3 table), and `playwright-core` + `@sparticuz/chromium` remain only as the named escape hatch gated on the Urdu Nastaliq CI golden test. No decision remains open here.
