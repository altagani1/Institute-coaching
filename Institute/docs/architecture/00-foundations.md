# 00 — Foundations (Global ADR)

**Status:** Accepted · **Date:** 2026-07-26 · **Scope:** Binding on all other architecture documents. Where a later doc conflicts with this one, this one wins unless it is amended here first.

---

## ADR-1: Application shape — modular monolith on Next.js 16.2 App Router

**Decision.** One deployable Next.js 16.2 application (App Router, `src/` directory, TypeScript strict). Business logic is organized as vertical **feature modules** under `src/features/`, with a hard server-only core under `src/server/`. Routing files under `src/app/` are thin shells that compose features; they contain no business logic. `proxy.ts` (formerly middleware) does optimistic auth redirects only; real authorization lives in the Data Access Layer (DAL), per the Next.js 16 auth guidance.

**Rationale.** A single team, one database, PWA/offline-first, and Vercel deployment all favor a monolith. Module boundaries (features may import `lib` and `server`, never each other's internals — enforced with `eslint-plugin-boundaries`) preserve a later extraction path to services without paying the distributed-systems tax now.

**Rejected.** (a) Separate API backend (NestJS/Express) + Next frontend: doubles deploy surface, duplicates Zod schemas and auth, and forfeits Server Actions/RSC data access. (b) Microservices: wrong at this scale; the "eventual microservices" requirement is satisfied by the module boundaries plus the extraction path in ADR-2.

**Canonical tree (reuse verbatim in all docs):**

```
src/
├── app/                          # Routing shell ONLY — no business logic
│   ├── (auth)/                   # login, forgot-password (public)
│   ├── (platform)/               # super-admin console (institutes, admins)
│   ├── (institute)/              # tenant app: one segment per module
│   │   ├── dashboard/  students/  teachers/  classes/  subjects/
│   │   ├── attendance/ fees/  expenses/  announcements/
│   │   ├── question-bank/  test-sessions/  marks/  reports/
│   │   └── portal/               # teacher portal surface
│   ├── api/v1/                   # Route Handlers: sync/, webhooks/, exports/, auth/
│   ├── layout.tsx  manifest.ts  forbidden.tsx  unauthorized.tsx
├── features/<module>/            # one folder per module (keys in ADR-10)
│   ├── components/               # module UI (server + client components)
│   ├── actions.ts                # Server Actions ('use server') — mutation entry
│   ├── queries.ts                # RSC read functions (delegate to server/dal)
│   ├── schemas.ts                # Zod schemas (shared client/server)
│   ├── permissions.ts            # module permission constants (ADR-5)
│   └── types.ts
├── server/                       # import 'server-only' at top of every file
│   ├── auth/                     # Auth.js config, session, permission checks
│   ├── dal/                      # session-verified, tenant-scoped reads
│   ├── services/                 # domain services, transactions, audit writes
│   ├── repositories/             # Prisma access per aggregate
│   ├── db/                       # Prisma client, RLS tenant-context helper
│   └── jobs/                     # scheduled work (reminders, retries)
├── lib/                          # isomorphic: money.ts, dates.ts, ids.ts,
│   │                             #   errors.ts, env.ts, permissions/ (catalog)
├── offline/                      # local-first: IndexedDB (Dexie), outbox,
│   │                             #   sync-client, service worker (Serwist)
├── components/                   # shared UI; components/ui = shadcn/ui
├── hooks/  stores/
└── proxy.ts                      # proxy (formerly middleware), Node runtime
prisma/
├── schema/                       # multi-file schema (one file per module)
├── migrations/
└── seed/
```

`next.config.ts` baseline: `cacheComponents: true`, `typedRoutes: true`, `reactCompiler: true`, `experimental.authInterrupts: true`. Caching uses `'use cache'` + `cacheLife`/`cacheTag`, invalidated with `updateTag(tag)` in Server Actions and `revalidateTag(tag, 'max')` elsewhere. Cached scopes never touch `cookies()`/`headers()`; session-derived values are passed in as arguments.

---

## ADR-2: Multi-tenancy — single database, `institute_id` everywhere, RLS as defense-in-depth

**Decision.** One Postgres database (Supabase). Every tenant-owned table carries `institute_id uuid NOT NULL` referencing `institutes(id)`, always the **first column of every composite index**. Enforcement is layered:

1. **Primary:** every DAL/repository call runs inside a tenant context; repositories accept a `TenantContext` and Prisma queries are always filtered by `institute_id` (a Prisma client extension injects it — no query ships without it).
2. **Defense-in-depth:** Postgres RLS on all tenant tables. The app connects as a non-`BYPASSRLS` role; each transaction issues `SET LOCAL app.institute_id = '<uuid>'` and policies check `institute_id = current_setting('app.institute_id')::uuid`. This holds under pooled connections because the GUC is transaction-scoped.

**Super-admin cross-tenant model.** `super_admin` has no standing per-tenant grants. Cross-tenant access happens two ways only: (a) the platform module (`institutes`, institute account management) via a dedicated DAL using `SET LOCAL app.role = 'super_admin'`, which platform-table policies honor; (b) **audited impersonation** — an explicit, time-boxed session that assumes the target institute's `admin` permission set, with impersonation start/stop and every action written to `audit_logs` with `on_behalf_of` set.

**Rejected.** Schema-per-tenant and database-per-tenant. At the target scale (dozens–hundreds of institutes, each small), they multiply Prisma migration runs by tenant count, break the single-schema Prisma workflow, complicate pooled connections (`search_path` churn), and make cross-tenant platform dashboards painful — for isolation we already get from RLS. **Migration path:** because every row is keyed by `institute_id` and no query joins across tenants, a large institute can graduate to its own database via filtered dump + a routing entry in `institutes` (a `database_url` override read by the Prisma client factory). That is a data move, not a redesign.

---

## ADR-3: Identifiers — client-generated UUIDv7 PKs; server-allocated business numbers

**Decision.** All primary keys are **UUIDv7**, column type `uuid`, generated **client-side** (`uuid` npm package, `v7()`), including on offline devices; the server generates the same way for server-originated rows. There is no DB default — the writer always supplies the id.

**Rationale.** Offline-first makes client generation mandatory: a receptionist must create a student, a payment, and their relations while disconnected, with stable ids that survive sync and are referenceable by other offline rows immediately. UUIDv7 is time-ordered — B-tree inserts stay right-leaning with near-serial index locality — and it is a native Postgres `uuid`.

**Rejected.** `bigserial` (requires central allocation — impossible offline); UUIDv4 (random inserts fragment indexes at scale); ULID/CUID2 (equivalent properties but non-standard column types or text storage; UUIDv7 is the RFC 9562 standard).

**Business numbers.** Human-facing numbers — `receipt_no`, `admission_no`, `roll_no`, `voucher_no`, `test_no` — are **not** ids. They are per-institute, per-kind gapless-enough sequences allocated **server-side** from a `number_sequences` table (`institute_id, kind, prefix, next_value`, allocated with `UPDATE … RETURNING` in the enclosing transaction). Formats like `RCP-2026-000123` are institute-configurable prefixes. **Offline note (binding):** offline-created records carry a device-local provisional reference; the final business number is allocated at sync acceptance. The exact provisional format, display rules, and collision policy are owned by the **sync spec** — no other document may define them.

---

## ADR-4: Naming conventions

| Layer | Convention | Example |
|---|---|---|
| Postgres tables | `snake_case`, **plural**, via Prisma `@@map` | `fee_payments` |
| Postgres columns | `snake_case` via `@map` | `admission_no`, `institute_id` |
| Postgres enums | snake type + lowercase values | `attendance_status: 'present'` |
| Prisma models | PascalCase singular, camelCase fields | `model FeePayment { admissionNo }` |
| Prisma enums | PascalCase name, snake values (`@map` as needed) | `AttendanceStatus.half_day` |
| Indexes/constraints | `idx_<table>_<cols>`, `uq_`, `fk_`, `chk_` | `uq_students_institute_id_admission_no` |
| TS files | kebab-case | `fee-receipt-card.tsx` |
| TS symbols | PascalCase types/components, camelCase functions, SCREAMING_SNAKE consts | `FeeLedgerEntry`, `PERMISSIONS` |
| URL segments & API paths | kebab-case, resources plural | `/api/v1/fee-payments` |
| Permission strings | `<resource>:<action>` lowercase | `students:create`, `fees:approve` |
| Domain events | `<module>.<entity>.<past-tense-verb>` | `fees.payment.recorded` |
| Error codes | `<PREFIX>_<REASON>` upper snake (prefixes in ADR-10) | `FEE_RECEIPT_ALREADY_VOIDED` |

Global (non-module) error prefixes are reserved: `AUTH_`, `VAL_` (validation), `TENANT_`, `PERM_`, `SYNC_`, `RATE_`, `INT_` (internal).

---

## ADR-5: RBAC — four fixed roles, static permission catalog in code

**Decision.** Roles are a closed enum: `super_admin`, `admin`, `teacher`, `receptionist`. Permissions are `resource:action` strings from a typed catalog. Actions: `create | read | update | delete | approve`. The **role→permission map is a static, versioned code map** in `src/lib/permissions/` (isomorphic), assembled from each module's `permissions.ts`. Enforcement is server-side in the DAL/services (`requirePermission(ctx, 'fees:approve')`, surfaced via `forbidden()`); the client uses the same catalog only to hide UI it can't use — and, critically, to gate actions **while offline**.

**Ownership scoping is data-driven, not string-encoded.** A teacher's `attendance:update` applies only to their assigned (class, section, batch) groups; the DAL resolves scope from `teacher_assignments`. Encoding `:own` into permission strings would double the catalog and still require the data lookup.

**Rationale for code over DB.** The requirement fixes exactly four roles with no custom-role feature. A code map is type-checked (adding a module without a matrix entry fails compile), reviewable in PRs, testable, and — decisive for this product — available offline inside the app bundle with zero staleness logic. A DB-driven map buys runtime editability nobody asked for, at the cost of caching, invalidation, and offline snapshotting. **Rejected:** `role_permissions` table (adopt later only if custom roles become a requirement; the string format is forward-compatible). **Rejected:** role checks at routes only — routes gate optimistically in `proxy.ts`, but every Server Action and DAL read re-checks, since Server Actions are publicly reachable POST endpoints.

**Permission matrix** (C/R/U/D/A; `(own)` = scoped to assignments; `I` = via audited impersonation only; `—` = none):

| # | Module | super_admin | admin | teacher | receptionist |
|---|---|---|---|---|---|
| 1 | Dashboard | I | R | R (own) | R (limited widgets) |
| 2 | Students | I | C R U D A | R (own) | C R U |
| 3 | Teachers | I | C R U D | R (self) | R |
| 4 | Classes | I | C R U D | R | R |
| 5 | Subjects | I | C R U D | R | R |
| 6 | Attendance | I | C R U A | C R U (own) | C R U (students only) |
| 7 | Fees | I | C R U D A | — | C R |
| 8 | Expenses | I | C R U D A | — | C R |
| 9 | Announcements | I | C R U D A | R | C R |
| 10 | Question Bank | I | C R U D | C R U D (own subjects) | — |
| 11 | Test Sessions | I | C R U D A | C R U (own) | R |
| 12 | Marks | I | R U A | C R U (own) | R |
| 13 | Reports | I | R | R (own) | R (fees/admissions) |
| 14 | Notifications | I | C R U D | R (own) | C R |
| 15 | Teacher Portal | I | R (oversight) | full (own data) | — |

Semantics: `A` on Fees = approve discounts/waivers/receipt voids; on Attendance = approve leave; on Marks = publish results; on Expenses = approve vouchers; on Announcements/Test Sessions = approve scheduled send/publish. Receptionist has **no delete anywhere** and cannot void payments (`fees:approve` is admin-only). Super admin additionally holds platform permissions (`institutes:*`, `institute-admins:*`, `institute-users:*`) outside this matrix. The platform console assigns only the predefined tenant roles; their permissions remain fixed by this catalog.

---

## ADR-6: Data conventions — soft delete, audit, timestamps, versioning

**Soft delete.** Tenant reference data uses `deleted_at timestamptz NULL`; live-row uniqueness uses partial unique indexes, e.g. `uq_students_institute_id_admission_no … WHERE deleted_at IS NULL`. Default reads exclude soft-deleted rows via the Prisma client extension.

**Never soft-deleted:** (a) **financial records** — `fee_payments`, `expense_vouchers` are append-only; corrections are compensating rows (`status = 'voided'` + `void_reason` + approving actor), never `DELETE` or `deleted_at` (the DB role has no `DELETE` grant on these tables); (b) **`audit_logs`** — append-only, retention by partition drop only; (c) **attendance records** — corrected in place (audited), never deleted, and there is no `attendance:delete` permission (matrix row 6). This includes sheets created for a wrong date/section: a hard delete has no tombstone to ship through pull and would be resurrected by the sync spec's natural-key upsert on rebase, so a mis-scoped sheet is neutralized by correcting its entries, not removed; (d) **sessions/login_history/sync logs** — hard-deleted by retention jobs; soft delete is meaningless there.

**Audit.** Single `audit_logs` table. Audited: every mutation to tenant data (written by the services layer in the same transaction), auth events (login, refresh, logout, failures), permission denials, impersonation start/stop, sync-conflict resolutions. Envelope:

```
audit_logs(id uuidv7, institute_id, actor_id, actor_role,
           on_behalf_of uuid NULL,           -- impersonation
           action text,                      -- event name, ADR-4 format
           entity_type text, entity_id uuid,
           before jsonb NULL, after jsonb NULL,
           request_id text, source text,     -- 'online' | 'sync'
           ip inet NULL, user_agent text NULL,
           occurred_at timestamptz)
```

**Timestamps.** Every table: `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL`, `created_by uuid`, `updated_by uuid`.

**Concurrency.** Every syncable table carries `version int NOT NULL DEFAULT 1`, incremented on update and used for optimistic-concurrency and conflict detection. The compare/merge/LWW semantics are **owned by the sync spec**; other documents must not redefine them.

---

## ADR-7: Money — integer paisa (`bigint` minor units)

**Decision.** All monetary amounts are stored as **paisa** in `BIGINT` columns named `*_paisa` (`amount_paisa`, `balance_paisa`); Prisma type `BigInt`. Formatting to PKR happens only at the presentation edge via `src/lib/money.ts`. Percentage discounts/fines compute in integer paisa with explicit half-up rounding at the point of derivation; derived amounts are stored, not recomputed.

**Rationale.** Fee/expense accounting demands exact integer arithmetic across ledger sums, partial payments, and balances. The decisive factor is offline-first: amounts must round-trip JS ↔ IndexedDB ↔ JSON sync payloads ↔ Postgres losslessly; integers serialize trivially, while `NUMERIC` maps to Decimal.js objects that don't survive IndexedDB/JSON cleanly. `BIGINT` removes overflow concern for any aggregate. **Rejected:** `NUMERIC(12,2)` (correct in-database, awkward at every JS boundary this product lives on); floats (never for money).

---

## ADR-8: Dates and timezones

**Decision.** All instants are `timestamptz` stored in UTC. Each institute has `timezone` (IANA string, default `'Asia/Karachi'`) in `institute_settings`; every "today"/"this month" computation (reminder scheduling, dashboard ranges, late-fee cutoffs) resolves in the institute's zone server-side. **Calendar-day facts use plain `DATE`**: `attendance_date`, `due_date`, `date_of_birth`, `test_date`, `joining_date`. These are civil dates — "attendance for 2026-07-26" must not shift when viewed from UTC infra; midnight-timestamp storage invites off-by-one-day bugs at exactly the boundaries that matter for billing. The rule "exactly one attendance record set per class-section per day" is only expressible cleanly as a unique constraint on a `DATE` column. **Rejected:** timestamptz-for-everything; per-user timezones (an institute is one physical place — one clock per tenant).

---

## ADR-9: Validation and error contract

**Decision.** **Zod at every boundary**, no exceptions: Server Action inputs, Route Handler bodies/query params, sync push/pull payloads, environment variables (`src/lib/env.ts`, validated at boot, fail-fast), SMS-provider webhook payloads, and AI-generation outputs. Schemas live in `features/<module>/schemas.ts` and are shared by client forms (react-hook-form `zodResolver`) and server revalidation — the client copy is UX; the server parse is the contract.

**Error envelope.** Route Handlers return HTTP errors as:

```json
{ "error": { "code": "FEE_RECEIPT_ALREADY_VOIDED", "message": "…", "details": { }, "requestId": "req_01H…" } }
```

Server Actions never throw across the wire; they return a discriminated union `{ ok: true, data } | { ok: false, error: ErrorEnvelope }` so React Query/`useActionState` and the offline outbox handle both uniformly. `requestId` is generated in `proxy.ts`, propagated via async context, attached to logs and `audit_logs`. `details` carries Zod issue paths for `VAL_*` codes. Codes use module prefixes from ADR-10 plus the reserved global prefixes from ADR-4; every thrown domain error is an `AppError` subclass in `src/lib/errors.ts` carrying its code. **Rejected:** ad-hoc `{ message }` errors and HTTP-status-only signaling — offline retry logic needs machine-readable codes to distinguish retryable (`SYNC_`, `RATE_`) from terminal (`VAL_`, `PERM_`) failures.

---

## ADR-10: Canonical module list and build-dependency order

Module keys below are the **only** names to be used for folders (`src/features/<key>`), permission resources, error prefixes, and event namespaces.

| Build order | Key | Error prefix | Scope (one line) | Depends on |
|---|---|---|---|---|
| 1 | `classes` | `CLS` | Academic sessions, classes, sections, batches, capacity, schedule | — |
| 2 | `subjects` | `SUB` | Subject CRUD, codes, teacher assignment, weekly schedule | classes |
| 3 | `students` | `STU` | Admission, profiles, guardians, CNIC/B-Form, enrollment history, status | classes |
| 4 | `teachers` | `TCH` | Profiles, salary, qualifications, assignments, documents | subjects |
| 5 | `attendance` | `ATT` | Exception-based student + teacher attendance, one set per class-section-day | students, teachers |
| 6 | `fees` | `FEE` | Structures, discounts/fines, partial/advance payments, receipts, ledger, reminders | students |
| 7 | `expenses` | `EXP` | Categorized + recurring expenses, vouchers, attachments, approval | teachers (salary) |
| 8 | `notifications` | `NTF` | In-app/SMS/push engine, scheduler, retries — consumed by fees, announcements | students, teachers |
| 9 | `dashboard` | `DSH` | Role-aware widgets and charts over fees/attendance/expenses aggregates | 5–8 |
| 10 | `announcements` | `ANN` | Targeted announcements (class/batch/teachers/parents), SMS, scheduling, expiry | notifications |
| 11 | `question-bank` | `QBK` | Question bank (MCQ/short/long/TF), difficulty/topic, manual/random/AI papers, PDF | subjects |
| 12 | `test-sessions` | `TST` | Monthly/term/custom sessions: classes, subjects, dates, marks, grading system | question-bank, classes |
| 13 | `marks` | `MRK` | Marks entry, grades, rank, report cards, result history, publish approval | test-sessions |
| 14 | `portal` | `PTL` | Teacher-facing surface composing attendance, tests, marks, salary slips | 5, 11–13 |
| 15 | `reports` | `RPT` | Cross-module reporting + PDF/Excel/CSV export, defaulters, P&L | all above |

Order rationale: `classes` is the root noun (students enroll into a class-section-batch triple); `fees` is the highest-priority module and lands as early as its dependencies allow (position 6); the `notifications` engine precedes anything that sends SMS; `reports` is last because it only reads what others write. Cross-cutting foundations (auth/tenancy/RBAC/offline shell) are phase 0, not modules.

---

## Amendment process

Changes to this document require updating the affected downstream docs in the same PR. The sync spec exclusively owns: offline business-number allocation, `version` conflict semantics, and outbox/replay behavior — referenced here (ADR-3, ADR-6) but defined there.
