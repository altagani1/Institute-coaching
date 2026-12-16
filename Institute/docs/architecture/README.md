# Institute-ERP — Architecture Documentation Index

**Status:** Complete pre-implementation architecture · **Date:** 2026-07-26 · **Stack:** Next.js 16.2 (App Router), TypeScript, Prisma + Supabase Postgres, Auth.js v5, Upstash Redis/QStash, Vercel

## Executive summary

Institute-ERP is a multi-tenant Academy Management System for private academies in the Pakistan market: CNIC/B-Form identifiers, SMS-first parent communication, PKR money stored as integer paisa, and an `Asia/Karachi` default clock per institute. It covers fifteen modules — students, teachers, classes, subjects, attendance, fees (highest priority), expenses, announcements, question bank with AI paper generation, test sessions, marks, reports, notifications, dashboard, and a teacher portal — under a four-role RBAC model (super admin, admin, teacher, receptionist) with a static, code-versioned permission catalog.

Three decisions define the architecture. First, it is an **offline-first PWA**: every daily-operations screen (admissions, fee collection, attendance, marks entry) reads and writes a device-local Dexie/IndexedDB mirror, never the network. A Serwist service worker serves the app shell offline, and updates roll out behind a user-prompted activation flow with a triple version gate so stale clients are never stranded with queued writes. Second, it is a **modular monolith**: one deployable Next.js 16.2 application whose business logic lives in vertical feature modules with ESLint-enforced boundaries over a `server-only` core (DAL → services → repositories), preserving a later service-extraction path without paying the distributed-systems tax now. Third, it is **multi-tenant on a single Postgres database**: every tenant row carries `institute_id`, injected by a Prisma client extension and enforced again by row-level security (`SET LOCAL app.institute_id`) as defense-in-depth, with a per-institute `database_url` graduation route for outsized tenants.

The sync design in one line: **clients push semantic mutations from a per-device outbox and pull row-versioned deltas by per-institute cursor; the server rebases every replayed intent through the same services layer as online writes — field-level HLC last-writer-wins for master data, append-only facts for money, and suspected duplicate payments held for admin review without consuming a receipt number.** This is what makes two receptionists collecting the same fee offline, attendance marked twice, and offline receipt numbering provably safe rather than hopeful.

Everything else hangs off these choices: client-generated UUIDv7 primary keys with server-allocated business numbers, Zod at every boundary, a single audit-log envelope, Cache Components (`'use cache'` + `cacheTag`) as the only caching model, Vercel Cron + QStash for SMS reminders and scheduled jobs, and a server-only Anthropic integration for AI paper generation. The system is sized for 50 → 50,000 students with explicit scaling levers at each tier, built by a two-person team over a phased roadmap that scaffolds offline-first in Phase 0 — because retrofitting it later would be a rewrite, not a feature.

---

## The 19 deliverables

Every deliverable requested in `context/requirements.md` (§ "Deliverables") and exactly where it lives:

| # | Deliverable | File | Section heading(s) |
|---|---|---|---|
| 1 | High-level architecture | `01-overview.md` | §1 "Executive summary" + "The eight defining decisions"; §6 "Why a modular monolith now — and the future service seams" (binding ADRs in `00-foundations.md`) |
| 2 | Complete feature breakdown | `01-overview.md` | §2 "Complete feature breakdown" (Phase-0 foundations + the 15 modules, priorities, dependencies) |
| 3 | System architecture diagram | `01-overview.md` | §3 "System architecture diagram" (Mermaid); §4 "Three annotated request lifecycles" |
| 4 | Database schema design | `02-database.md` | §1 "Schema-wide conventions"; §§2–11 domain-by-domain tables; §§12–14 enums/normalization/denormalizations; §§15–17 Prisma organization, migrations, seeds |
| 5 | ER diagram | `02-database.md` | Four Mermaid ERDs: "ER diagram — academic & people & attendance" (§5), "— finance" (§6), "— assessment" (§9), "— platform, communications & sync" (§11) |
| 6 | Folder structure | `00-foundations.md` | ADR-1 "Canonical tree" (binding); expanded in `06-frontend-ui.md` §1 "Folder structure"; Prisma layout in `02-database.md` §15.1 |
| 7 | API architecture | `03-backend-api.md` | §1 "Layering"; §10 "The API catalog" (every endpoint: module, sync, cron, webhook, auth, health) |
| 8 | Authentication architecture | `04-auth-security.md` | §1 "Authentication — Auth.js v5"; §2 "Request-protection layers"; §3 "RBAC enforcement" (permission matrix in `00-foundations.md` ADR-5; offline auth in `05-offline-pwa.md` §7) |
| 9 | Notification architecture | `09-notifications.md` | Entire document (domain model, transactional outbox, channels, cron catalog, retries, delivery tracking) |
| 10 | AI architecture | `10-ai.md` | Entire document (trust boundary, model routing, SELECT/DRAFT modes, prompts, quotas, governance) |
| 11 | Deployment architecture | `11-deployment-scaling.md` | §1 "Production topology"; §2 "Environments"; §3 "Connection pooling"; §4 "CI/CD — GitHub Actions"; §5 monitoring; §6 backups/DR |
| 12 | Security architecture | `04-auth-security.md` | §4 "Postgres RLS — defense-in-depth"; §5 "Audit logging"; §6 "Security architecture" (OWASP, CSRF, XSS, headers, cookies, secrets, field-level protection); §7 "Threat model — top 8" |
| 13 | UI architecture | `06-frontend-ui.md` | Entire document (RSC/client policy, components, theming, forms, data layer, tables, charts, layout, UX states, accessibility) |
| 14 | Development roadmap | `12-roadmap.md` | §1 "Development roadmap" (phases: objectives, durations, dependencies, exit criteria); §2 "Testing strategy" |
| 15 | Suggested npm packages | `12-roadmap.md` | §3 "Suggested npm packages (consolidated)" + §3.1 version pinning (per-area decisions also in `06-frontend-ui.md` "Package decision summary") |
| 16 | Risks and mitigation | `12-roadmap.md` | §4 "Risks and mitigation" |
| 17 | Future improvements | `12-roadmap.md` | §5 "Future improvements (post-GA backlog, in rough value order)" |
| 18 | Best practices | `12-roadmap.md` | §6 "Best-practices summary (binding)" |
| 19 | Final implementation sequence | `12-roadmap.md` | §7 "Final implementation sequence" |

The offline-first PWA design — the hardest requirement — is not a numbered deliverable but underpins most of them: `context/sync-decision.md` (the binding sync spec) and `05-offline-pwa.md` (the client-side engineering spec).

---

## Recommended reading order

Not the file order. Ownership flows downhill — later docs conform to earlier ones and re-decide nothing.

| Step | Read | Why here |
|---|---|---|
| 0 | `context/requirements.md`, `context/nextjs16-brief.md` | The source of truth, and the Next.js 16.2 idioms (`proxy.ts`, `'use cache'`, `updateTag`, Server Actions) every doc assumes |
| 1 | `00-foundations.md` | The ten binding ADRs: monolith shape, tenancy, IDs, naming, RBAC, data conventions, money, dates, validation, module order. Everything else conforms to this |
| 2 | `context/sync-decision.md` | The sync spec. Owns conflict semantics, offline business-number allocation, and outbox/replay behavior — read before any doc that mentions "offline" (i.e., all of them) |
| 3 | `01-overview.md` | The big picture: defining decisions D1–D8, feature breakdown, system diagram, request lifecycles |
| 4 | `02-database.md` | Every table, index, constraint, ERD, and the Prisma/migration/seed strategy |
| 5 | `03-backend-api.md` | Layering, errors, caching, transactions, and the full endpoint catalog |
| 6 | `04-auth-security.md` | Token model, protection layers, RLS, audit, OWASP, threat model |
| 7 | `05-offline-pwa.md` | The sync spec made concrete client-side: Dexie schema, outbox machine, protocol walkthroughs, SW updates |
| 8 | `06-frontend-ui.md` | Rendering policy, component system, forms, tables, layout, accessibility |
| 9 | `07-modules-academic.md`, `08-modules-finance-assessment.md` | Per-module designs (screens, data, permissions, offline behavior, edge cases) |
| 10 | `09-notifications.md`, `10-ai.md` | The two cross-cutting engines: SMS/push/in-app + scheduling; AI paper generation |
| 11 | `11-deployment-scaling.md` | Topology, CI/CD, DR, performance playbook, 50→50,000 scaling narrative |
| 12 | `12-roadmap.md` | Phases, testing, packages, risks, and the final implementation sequence |

Optional background: `context/sync-proposal-a.md` / `-b.md` / `-c.md` — the three competing sync designs evaluated in `sync-decision.md`.

---

## Document inventory

| File | One-line description | ~Words |
|---|---|---|
| `00-foundations.md` | Global ADRs (1–10) binding on all other docs: app shape, tenancy, IDs, naming, RBAC matrix, data/money/date conventions, module order | 2,900 |
| `01-overview.md` | High-level architecture, defining decisions D1–D8, complete feature breakdown, system diagram, annotated request lifecycles | 4,200 |
| `02-database.md` | Full schema: ~60 tables across 10 domains, 4 ERDs, enum catalog, normalization notes, Prisma multi-file layout, migration + seed strategy | 12,500 |
| `03-backend-api.md` | Server layering, error taxonomy, logging, cache-tag catalog, transactions, rate limiting, uploads, PDFs, and the complete API catalog | 7,600 |
| `04-auth-security.md` | Auth.js v5 token model, DAL/service protection layers, RLS, audit logging, OWASP mapping, headers/cookies/secrets, threat model | 6,200 |
| `05-offline-pwa.md` | Client offline spec: manifest/SW, Dexie schema + migrations, outbox state machine, protocol walkthroughs, update gates, offline auth | 7,000 |
| `06-frontend-ui.md` | Frontend architecture: RSC/client split, shadcn/Tailwind v4 tokens, forms, Dexie-vs-React-Query data layer, tables, charts, a11y | 5,700 |
| `07-modules-academic.md` | Module designs: classes, subjects, students, teachers, attendance, dashboard, teacher portal | 6,900 |
| `08-modules-finance-assessment.md` | Module designs: fees (highest priority), expenses, announcements, question bank, test sessions, marks, reports | 8,700 |
| `09-notifications.md` | Notification engine: in-app/SMS/push channels, transactional outbox, Vercel Cron + QStash scheduling, retries, delivery tracking | 5,900 |
| `10-ai.md` | AI paper generation: server-only Anthropic service, SELECT/DRAFT modes, prompt caching, reliability, quotas, governance | 3,200 |
| `11-deployment-scaling.md` | Topology, environments, pooling, CI/CD + migration safety, monitoring, backups/DR, performance playbook, scaling tiers | 5,900 |
| `12-roadmap.md` | Phased roadmap, testing strategy, consolidated package list, risk register, future improvements, best practices, implementation sequence | 7,600 |
| `context/requirements.md` | The full product requirements — source of truth | 1,000 |
| `context/nextjs16-brief.md` | Next.js 16.2 constraints brief; the idioms all docs must use | 550 |
| `context/sync-decision.md` | The binding sync spec: Proposal A chassis + grafts G1–G3, protocol, metadata, conflict semantics | 3,500 |
| `context/sync-proposal-a.md` | Candidate: row-versioned delta sync with server-authoritative rebase (chosen chassis) | 2,900 |
| `context/sync-proposal-b.md` | Candidate: operation/event-log sync (source of the held-payments and up-converter grafts) | 2,900 |
| `context/sync-proposal-c.md` | Candidate: hybrid sync (source of the auth-grace, epoch, and counter-table grafts) | 3,000 |

---

## Key decisions at a glance

- **Modular monolith** on Next.js 16.2 App Router: vertical modules under `src/features/`, `server-only` core (`dal/` → `services/` → `repositories/`), `src/app/` as routing shell only; boundaries enforced by `eslint-plugin-boundaries` (ADR-1).
- **Single-DB multi-tenancy**: `institute_id` on every tenant row, injected by a Prisma client extension, re-enforced by Postgres RLS via `SET LOCAL app.institute_id`; per-institute `database_url` graduation for outsized tenants (ADR-2).
- **Client-generated UUIDv7 PKs** everywhere; human-facing business numbers (`receipt_no`, `admission_no`, …) allocated server-side from `number_sequences`; offline writes carry provisional refs until sync acceptance (ADR-3, sync spec §6).
- **Sync = Proposal A chassis**: row-versioned delta pull per institute cursor + server-authoritative semantic-mutation push replayed through the same services as online writes (sync spec §1).
- **Three grafts make money safe**: held payments (`needs_review`, no receipt number consumed) for suspected offline duplicates; server-side op-schema up-converters (queued mutations never rewritten on-device); capture-only auth grace so cash collection still queues past the 14-day offline window (G1–G3).
- **Conflict semantics by category**: field-level HLC last-writer-wins for master data; append-only compensating facts (never LWW, never deleted) for payments/vouchers; union-merge for attendance's one-sheet-per-class-day (ADR-6, sync spec §4).
- **Local layer**: Dexie v4 mirror = normalized Postgres subset, `useLiveQuery` as the only read primitive on offline-capable screens, per-device outbox; SQLite-wasm rejected (sync spec §2).
- **Service worker**: Serwist, user-prompted activation (never auto-`skipWaiting`), triple version gate incl. `426 SYNC_UPGRADE_REQUIRED`, kill switch (05 §6).
- **RBAC**: four fixed roles, static `resource:action` catalog in code (offline-available, type-checked); ownership scoping data-driven via `teacher_assignments`; enforcement in DAL/services, `proxy.ts` optimistic only (ADR-5, 04 §2).
- **Auth**: Auth.js v5 credentials, 15-min access JWT + rotating refresh with reuse detection (30-day absolute), device registration + revocation, PIN-wrapped local session cache for offline (04 §1, 05 §7).
- **Caching**: Cache Components only — `'use cache'` + `cacheLife`/`cacheTag`, `updateTag(tag)` in Server Actions, `revalidateTag(tag, 'max')` elsewhere; session values passed into cached scopes as arguments (D6, 03 §4).
- **Money = integer paisa** in `BIGINT` `*_paisa` columns; UTC `timestamptz` instants + plain `DATE` civil dates; one IANA timezone per institute (ADR-7/8).
- **Zod at every boundary** with a machine-readable error envelope (`{ error: { code, message, details, requestId } }`); Server Actions return discriminated unions, never throw across the wire (ADR-9).
- **Scheduling**: Vercel Cron ticks + Upstash QStash durable delivery (retries + DLQ) behind a transactional outbox; provider-agnostic SMS adapter for the Pakistan aggregator market (D7, 09).
- **AI**: `@anthropic-ai/sdk` in a server-only service; SELECT (compose from bank) and DRAFT (new candidates into a review queue) modes; Zod-validated structured output, teacher approval before anything persists; random generator as fallback (10).
- **Scaling posture**: comfortable to ~5,000 students/institute and hundreds of institutes as-is; 50,000-student path = per-table-group sync-counter sharding + tenant DB graduation — data moves, not redesigns (11 §8).
