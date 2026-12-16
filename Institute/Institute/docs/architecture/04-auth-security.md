# 04 — Authentication & Security Architecture

**Status:** Accepted · **Date:** 2026-07-26 · **Depends on:** `00-foundations.md` (ADR-2 tenancy, ADR-5 RBAC, ADR-6 audit, ADR-9 errors), `context/sync-decision.md` §7 (offline auth policy — binding), `context/nextjs16-brief.md`.

This document owns: the Auth.js configuration, token/session model, revocation, session/device management, the layered request-protection design, RLS policy shapes, audit-log mechanics, and the application security architecture (OWASP mapping, headers, secrets, field encryption, rate limiting, threat model). It does **not** re-decide anything owned by the sync spec (offline grace, session_cache, device PIN, device revocation semantics) — those are referenced and constrained here, defined there.

---

## 1. Authentication — Auth.js v5

### 1.1 Package, provider, password storage

- **Packages:** `next-auth@^5` (Auth.js v5) with the built-in **Credentials provider** only. No OAuth providers at launch — academy staff in this market do not reliably have Google/Microsoft identities, and offline-first makes redirect-based flows a poor fit. The Credentials provider's `authorize()` delegates to `src/server/auth/credentials.ts` (verify + lockout + login-history capture in one service).
- **Password hashing:** **argon2id** via **`@node-rs/argon2`** (napi-rs prebuilt binaries — no node-gyp build on Vercel; rejected the `argon2` package for heavier native-build surface, and bcrypt for its 72-byte truncation and weaker GPU resistance). Parameters per OWASP 2025 guidance: `memoryCost: 19456` KiB, `timeCost: 2`, `parallelism: 1`. The encoded hash (parameters + salt embedded) is stored in `users.password_hash text`. Parameter upgrades re-hash lazily on next successful login.
- **Password policy:** minimum 10 characters, strength gate via `@zxcvbn-ts/core` (score ≥ 3), no composition rules (NIST 800-63B). Password set/reset is an **online-only** operation; k-anonymity breach check (HIBP range API) at set time, fail-open if the API is unreachable.
- **Password reset:** receptionist/teacher resets are performed by the institute admin (SMS-first market; staff emails are unreliable). Admin resets issue a single-use temporary password with `users.must_change_password = true`. Super-admin resets institute admins the same way from the platform module. Self-service SMS-OTP reset is deferred (Open questions).
- **Route mount:** Auth.js handlers live at `src/app/api/v1/auth/[...nextauth]/route.ts` with `basePath: '/api/v1/auth'` — consistent with the foundations tree (`api/v1/auth/`). Login UI at `src/app/(auth)/login/page.tsx`.

### 1.2 Token model — short-lived access + rotating refresh

Binding numbers come from sync-decision §7: **15-minute access JWT**, **rotating refresh token**, **30-day absolute session lifetime** (≥ 2× the 14-day offline-work window).

Auth.js runs with `session: { strategy: 'jwt' }`. The session cookie is an Auth.js-encrypted JWE (A256GCM via `AUTH_SECRET`); clients treat it as opaque. Inside it we manage a two-tier lifetime:

- The JWT carries `accessExpiresAt = iat + 15m`. While fresh, `verifySession()` trusts the claims (plus the denylist check, §1.5).
- When stale, the `jwt` callback performs **refresh rotation**: the embedded refresh-token secret is hashed (SHA-256) and matched against the `sessions` row; on match, a new refresh secret is minted, the row is updated (old hash kept as `previous_token_hash` with a 60-second grace window for network races), and a fresh JWE is issued with a new `jti`.
- At `absolute_expires_at` (30 days from login) rotation refuses; the user must re-authenticate. Offline, this surfaces as the sync spec's capture-only grace mode — the server is never consulted while offline, so access-token expiry offline is irrelevant by design.

### 1.3 Session token shape

| Claim | Type | Content |
|---|---|---|
| `sub` | uuid | `userId` |
| `iid` | uuid | `instituteId` (NULL only for `super_admin` outside impersonation) |
| `role` | enum | `super_admin \| admin \| teacher \| receptionist` |
| `pv` | string | **Permissions hash** — first 16 hex chars of SHA-256 over the canonical serialized role→permission catalog (`src/lib/permissions/`) |
| `sid` | uuid | `sessions.id` — the server-side session row |
| `jti` | uuid | Unique per issued access token; denylist key |
| `act` | uuid? | Impersonation only: the real super-admin actor (maps to `on_behalf_of` in audit) |
| `impExp` | ts? | Impersonation expiry (≤ 60 min, non-renewable without re-elevation) |
| `aud` | string | `'app'` (cookie) or `'sync'` (bearer, §1.6) |
| `did` | uuid? | `sync_devices.id` — present on `'sync'`-audience tokens |
| `iat` / `exp` | ts | `exp` = absolute cookie lifetime; `accessExpiresAt` claim governs the 15-min tier |

**Why a permissions *hash*, not a permissions *list*:** the role→permission map is a static, versioned code map (ADR-5); embedding ~60 permission strings per token bloats every request for zero authority — the server always resolves `role → permissions` from the **currently deployed** catalog at check time, so a deploy that tightens the matrix takes effect immediately for outstanding tokens. `pv` exists so (a) audit logs record which catalog version authorized an action, and (b) the offline client can detect that its bundled catalog snapshot in `session_cache` is stale relative to the server and refresh it on next connectivity.

### 1.4 Why JWT sessions, not DB sessions

**Decision: JWT strategy.** Trade-off record:

- **Offline-first is decisive.** The client must make authz decisions (route guards, outbox enqueue gating) for up to 14 days with zero server contact. A DB-session model has no offline story at all — there is nothing local to trust. The JWT model composes exactly with sync-decision §7: on each successful refresh the client snapshots `session_cache` (userId, role, permission catalog version, scope descriptor, `offlineGraceUntil`), and offline decisions run against that snapshot, with **every mutation re-authorized server-side at replay** as the real gate.
- **Request-path cost.** DB sessions put a Postgres read in front of every RSC render and Server Action. JWT verification is CPU-only; our only network hop is one Redis denylist `GET` (pipelined, ~1 ms from Vercel to Upstash).
- **The classic JWT weakness — irrevocability — is bought back** with the `jti`/`sid` denylist (§1.5) plus the 15-minute access tier: the maximum window a revoked-but-not-denylisted token could survive is one Redis outage shorter than 15 minutes, and we fail closed for privileged operations (§1.5).
- **Rejected:** Auth.js `database` strategy + Prisma adapter (no offline story, per-request DB read, still needs a custom refresh model for the sync bearer token); split model (DB sessions online, JWT offline) — two authz code paths is exactly the kind of drift that creates holes.

### 1.5 Rotation, reuse detection, revocation

- **Rotation:** every refresh mints a new refresh secret and new `jti`; `sessions.rotation_count` increments; `last_used_at`, `ip`, `user_agent` update.
- **Reuse detection:** a presented refresh hash matching neither `refresh_token_hash` nor `previous_token_hash` (or matching `previous` outside its 60 s grace) is treated as **token theft**: the session row is revoked (`revoked_at`, `revoke_reason = 'refresh_reuse'`), `deny:sid:<sid>` is written to Redis, and a `refresh_reused` row lands in `login_history`. The user re-authenticates; the admin sees the event.
- **Revocation — jti/sid denylist in Upstash Redis:**
  - `deny:jti:<jti>` — single access token, TTL = remaining access lifetime (≤ 15 min).
  - `deny:sid:<sid>` — whole session (logout-everywhere, admin force-logout, password change, device revocation), TTL = remaining absolute lifetime (≤ 30 d).
  - `verifySession()` pipelines both `GET`s. **Failure policy when Redis is unreachable:** fail-**open** for reads and ordinary mutations (blast radius = one 15-minute access tier), fail-**closed** (`503 AUTH_REVOCATION_UNAVAILABLE`) for privileged operations — every ADR-5 `approve` action, payment voids, user/session/device management, impersonation, and the platform module.
- **Revocation triggers:** explicit logout; "log out other devices"; password change (revokes all sids except current); admin disables a user (`users.status = 'disabled'` + all sids denied); sync device revocation (`sync_devices.revoked_at` — sync spec owns the client purge behavior); impersonation end.

### 1.6 Sync bearer token

Sync Route Handlers authenticate via `Authorization: Bearer` — not cookies — so the sync client and Background Sync work without cookie scope issues (sync-decision §5). The web session mints it:

| Endpoint | Purpose |
|---|---|
| `POST /api/v1/auth/token` | Exchanges a valid session cookie for a 15-min JWE with `aud: 'sync'`, `did` bound to the registered device. Held in memory and mirrored to `session_cache` for the offline snapshot. Rate-limited per session. |

Sync handlers verify: decode JWE → `aud === 'sync'` → denylist check → `did` matches the pushing `deviceId` and the device is not revoked. A stolen sync token is thus device-bound and 15 minutes long.

### 1.7 Sessions, devices, login history

Two auth tables (both hard-deleted by retention jobs per ADR-6 — soft delete is meaningless here):

```
sessions(id uuidv7 PK, institute_id uuid NULL, user_id uuid NOT NULL,
         refresh_token_hash text NOT NULL,          -- sha256(secret); raw never stored
         previous_token_hash text NULL, previous_valid_until timestamptz NULL,
         rotation_count int NOT NULL DEFAULT 0,
         device_id uuid NULL REFERENCES sync_devices(id),
         ip inet, user_agent text, platform text,
         created_at timestamptz, last_used_at timestamptz,
         absolute_expires_at timestamptz NOT NULL,   -- login + 30d
         revoked_at timestamptz NULL, revoke_reason text NULL)
  -- idx_sessions_user_id_last_used_at; uq_sessions_refresh_token_hash

login_history(id uuidv7 PK, institute_id uuid NULL, user_id uuid NULL,
         identifier text NOT NULL,                   -- normalized attempted username
         event text NOT NULL,  -- login_success | login_failed | logout | refresh_reused
                               -- | lockout | unlock | password_changed
                               -- | impersonation_start | impersonation_end
         session_id uuid NULL, device_id uuid NULL,
         ip inet, user_agent text, occurred_at timestamptz NOT NULL)
  -- idx_login_history_institute_id_occurred_at; retention: hard-delete after 400 days
```

`login_history` rows are written synchronously inside the auth service (failures included — `user_id` NULL for unknown identifiers, so credential-stuffing patterns are visible). Auth events are additionally mirrored into `audit_logs` per ADR-6 for the unified forensic timeline.

**Management UI** (all under `src/app/(institute)/settings/`):

| Route | Who | Shows / allows |
|---|---|---|
| `/settings/sessions` | every role (self) | Own active sessions (device label from UA, IP, last used, "current"), revoke one, revoke all others |
| `/settings/security/users` | admin | Users list, disable/enable, force-logout (deny all sids), temp-password reset |
| `/settings/security/login-history` | admin (institute-wide), others (self) | Filterable `login_history` |
| `/settings/security/devices` | admin | Sync-device dashboard (`sync_devices`: last_seen, unsynced staleness, client build) + revoke — behavior per sync spec |
| `(platform)/security` | super_admin | Cross-institute admin sessions, impersonation log |

Session-management mutations are Server Actions in `src/server/auth/actions.ts` — auth is phase-0 infrastructure, not an ADR-10 module, so it does not get a `src/features/<key>` folder.

**Impersonation** (mechanics for ADR-2's policy): super-admin invokes `startImpersonation(instituteId, reason)` → new `sessions` row + JWE with `act`, `impExp = now + 60min`, `role: 'admin'`, target `iid`; banner rendered on every page; every audit row carries `on_behalf_of = act`; `endImpersonation` (or expiry) denies the sid. Reason is mandatory and audited.

---

## 2. Request-protection layers

Authorization is enforced in **depth-ordered layers**; each inner layer assumes the outer ones are compromised.

```mermaid
flowchart LR
  R[Request] --> P["L0 proxy.ts\noptimistic redirect only"]
  P --> E["RSC page / Server Action / Route Handler"]
  E --> D["L1 DAL verifySession()\nJWE + denylist -> unauthorized()"]
  D --> S["L2 requirePermission()\ncatalog + data scope -> forbidden()"]
  S --> T["L3 tenant transaction\nPrisma ext injects institute_id"]
  T --> G["L4 Postgres\nRLS policies + role grants"]
```

### 2.1 L0 — `proxy.ts` (formerly middleware): optimistic checks only

Per the Next.js 16 brief, `proxy.ts` runs on the Node.js runtime and is **not** an authorization boundary. It **may**:

- Decode the session JWE (CPU-only; it has `AUTH_SECRET`) to check *presence and well-formedness* — no Redis, no Postgres, no denylist, no fetch.
- Redirect unauthenticated users on protected routes to `/login?next=…`; redirect authenticated users away from `(auth)` routes.
- Apply the **coarse role gate** from the static route map (§3.1): e.g., a `receptionist` token hitting `(platform)` routes is redirected to their role home. This is UX, not security.
- Generate `requestId` (propagated via `AsyncLocalStorage` in `src/server/request-context.ts`) and attach security headers to dynamic responses (§6.3).

It **may not**: perform DB/Redis lookups, evaluate data scopes, be cited as the protection for anything, or short-circuit Server Actions (which are publicly reachable POSTs regardless of what the proxy redirects). Matcher excludes `_next/static`, `sw.js`, `manifest.webmanifest`, icons, and `/api/v1/webhooks/*` (signature-verified instead, §6.2).

### 2.2 L1 — DAL session verification, everywhere

Every RSC read, every Server Action, every Route Handler begins with the DAL:

```ts
// src/server/dal/session.ts  (import 'server-only'; React cache() per request)
export const verifySession: () => Promise<SessionContext>;   // unauthorized() on failure
export type SessionContext = {
  userId: string; instituteId: string; role: Role;
  sid: string; jti: string; permissionsVersion: string;
  onBehalfOf?: string; requestId: string;
};
```

Steps: `await cookies()` (or `Authorization` header in Route Handlers) → decode JWE → access-tier freshness (rotate if stale) → pipelined `deny:jti`/`deny:sid` check → construct `SessionContext`. Memoized with React `cache()` so layouts, pages, and nested queries in one request pay once.

**Cache-boundary rule (Next 16):** `verifySession()` touches runtime APIs and must never be called inside a `'use cache'` scope. Cached query functions receive `instituteId`/`role`/scope values as **arguments** (they become part of the cache key), extracted by the caller *outside* the cached boundary — this is also what makes per-tenant cache isolation automatic.

### 2.3 L2 — permission checks in the service layer

```ts
// src/server/auth/permissions.ts
export function requirePermission(ctx: SessionContext, p: Permission): void; // forbidden() | AppError
export function assertTeacherOwnsGroup(ctx, classId, sectionId, batchId): Promise<void>;
```

Every service method (the only writers of tenant data) begins with `requirePermission`; scoped roles additionally pass through data-scope assertions (§3.2). Sync rebase handlers in `src/server/services/sync/handlers/` call the **same** functions against the pusher's *current* session — this is the "re-authorized at replay" guarantee the offline grace policy leans on. Permission denials are audited (`action: 'auth.permission.denied'`).

### 2.4 `forbidden()` / `unauthorized()` conventions

With `experimental.authInterrupts: true`:

- **RSC render paths** (pages, layouts, `queries.ts`): `unauthorized()` for missing/invalid session → renders `src/app/unauthorized.tsx` (login prompt preserving `next`); `forbidden()` for a valid session lacking permission → renders `src/app/forbidden.tsx` (403 with role-home link). Both files exist at the app root per the foundations tree.
- **Server Actions**: per ADR-9 they never throw across the wire — expected denials return `{ ok: false, error: { code: 'PERM_FORBIDDEN' | 'AUTH_SESSION_EXPIRED', … } }` so forms and the offline outbox classify them as terminal. Exception: a dead session discovered mid-action calls `unauthorized()` — a whole-page takeover is the correct UX there.
- **Route Handlers** (sync, exports, webhooks): pure HTTP — `401`/`403` with the ADR-9 JSON envelope (`AUTH_*` / `PERM_*` codes). Machine-readable codes are what the sync client's retry/dead-letter logic keys on; interrupts render HTML and are wrong here.

---

## 3. RBAC enforcement (on top of the ADR-5 matrix)

### 3.1 Permission-based route map

`src/lib/permissions/route-map.ts` — a typed, isomorphic map from route segment to required permission (checked against `typedRoutes` so a renamed segment fails compile). Consumed by: `proxy.ts` (coarse redirect), the `(institute)` layout guard (authoritative `forbidden()`), and the sidebar/command-palette (hide what you can't open — and gate **offline** navigation against the `session_cache` snapshot).

| Route group | Required permission | Notes |
|---|---|---|
| `/dashboard` | `dashboard:read` | Widget set further filtered by role |
| `/students/**` | `students:read` | `students/new` → `students:create` |
| `/teachers/**` | `teachers:read` | Teacher sees self only (scope, not route) |
| `/classes/**`, `/subjects/**` | `classes:read`, `subjects:read` | |
| `/attendance/**` | `attendance:read` | |
| `/fees/**` | `fees:read` | Teachers have no `fees:read` → forbidden |
| `/expenses/**` | `expenses:read` | Teachers forbidden |
| `/announcements/**` | `announcements:read` | |
| `/question-bank/**` | `question-bank:read` | Receptionist forbidden |
| `/test-sessions/**`, `/marks/**` | `test-sessions:read`, `marks:read` | |
| `/reports/**` | `reports:read` | Receptionist limited to fees/admissions reports (in-module check) |
| `/portal/**` | role `teacher` (+ admin oversight read) | |
| `(platform)/**` | role `super_admin` | Platform permissions outside the matrix |
| `/settings/security/**` | role `admin` | §1.7 |

Route access is necessary, never sufficient: the page's DAL reads re-check the same permission plus scope.

### 3.2 Teacher data-scoping — own classes only

Scope is **data-driven** (ADR-5), resolved from `teacher_assignments` (teacher × class × section × batch × subject):

- The DAL exposes `getTeacherScope(ctx)` — the assigned (class, section, batch) triples and subject ids, computed once per request (React `cache()`), passed as an argument into any cached query.
- Every teacher-role repository read appends the scope predicate (students by enrollment triple, attendance sheets by triple, test sessions/marks by triple + subject, question bank by own subjects). Every teacher-role write asserts `assertTeacherOwnsGroup(...)` before the service proceeds; failure → `forbidden()` + audit.
- **Offline parity:** the pull scope table in sync-decision §5 gives a teacher's device *only* assigned-group rows, so the local mirror physically cannot leak other classes; `sync_scope_versions` bumps on assignment change force a bucket reset. Server-side scoping remains authoritative for online reads and replayed mutations.

### 3.3 Receptionist restrictions

Enforced at four layers, not by UI hiding alone:

- **Catalog:** no `*:delete` anywhere; no `fees:approve` (cannot void payments or approve discounts/waivers); no `marks:*` beyond read; no `question-bank:*`; no teacher-salary visibility.
- **Services:** void/approve service methods call `requirePermission(ctx, '<module>:approve')` — receptionist fails regardless of route or payload; sync replay of a hand-crafted `fees.voidPayment` mutation fails identically (`PERM_FORBIDDEN`, dead-lettered).
- **Database:** the runtime DB role has **no `DELETE` grant** on `fee_payments`/`payment_voids`/`expense_vouchers`/`audit_logs` (ADR-6) — even a service-layer bug cannot express a receptionist delete of financial history.
- **Offline mirror:** receptionist pull buckets exclude marks and salary tables entirely (sync-decision §5) — no marks/salary data at rest on reception devices.

---

## 4. Postgres RLS — defense-in-depth

RLS is the layer that survives an application bug (a missed tenant filter, a confused-deputy service call). It is *always on* but *never relied on alone* — Prisma-extension filtering (ADR-2) remains primary because RLS errors surface as silent empty results, which are miserable to debug as a first line.

### 4.1 Database roles and how Prisma connects

| Role | Used by | Rights |
|---|---|---|
| `app_runtime` | The app at runtime (`DATABASE_URL`, Supavisor **transaction-mode** pooler, port 6543) | `LOGIN`, **non-`BYPASSRLS`**; `SELECT/INSERT/UPDATE` per table; `DELETE` only where hard delete is legitimate (sessions, login_history, sync logs, notification logs); **no `DELETE`** on financial tables and `audit_logs`; **no `UPDATE`** on `audit_logs`; no DDL |
| `app_migrator` | `prisma migrate` in CI only (`DIRECT_URL`, port 5432) | DDL owner of the schema; never used at runtime |
| `postgres` / Supabase `service_role` | Humans, break-glass | Bypasses RLS — **never configured in the app** |

**Trade-off — direct role vs Supabase service key.** The Supabase service key (and the `postgres` superuser behind it) carries `BYPASSRLS`: connecting Prisma through it makes every RLS policy decorative and concentrates a god-credential in the app's env. We instead provision `app_runtime` ourselves (a migration script, not the dashboard) and put *that* in `DATABASE_URL`. Costs we accept: we manage one extra credential, and Supabase dashboard tooling assumes its own roles. We also do not use PostgREST/supabase-js at all — and because our policies key on a GUC that PostgREST never sets, a leaked anon key yields zero rows by construction (§4.3).

### 4.2 Tenant context injection

Transaction-scoped GUC, safe under pooling because `SET LOCAL` dies with the transaction (ADR-2). The Prisma client extension exposes `db.tenant(ctx)` whose operations always run inside an interactive transaction that first executes, **parameterized** (never string-interpolated):

```sql
SELECT set_config('app.institute_id', $1, true);   -- $1 = ctx.instituteId
SELECT set_config('app.role',         $2, true);   -- 'admin' | 'teacher' | … | 'super_admin'
SELECT set_config('app.user_id',      $3, true);
```

Services already run in transactions (ADR-6 audit-in-same-tx); single reads get an implicit wrapper from the extension. A `pgtap`-style CI test asserts every tenant table has RLS enabled and a policy — a new table without a policy fails the pipeline.

### 4.3 Policy shape (example: `students`)

```sql
ALTER TABLE students ENABLE ROW LEVEL SECURITY;
ALTER TABLE students FORCE ROW LEVEL SECURITY;      -- binds even the table owner

CREATE POLICY tenant_select ON students FOR SELECT
  USING (institute_id = current_setting('app.institute_id', true)::uuid);

CREATE POLICY tenant_write ON students FOR INSERT
  WITH CHECK (institute_id = current_setting('app.institute_id', true)::uuid);

CREATE POLICY tenant_update ON students FOR UPDATE
  USING      (institute_id = current_setting('app.institute_id', true)::uuid)
  WITH CHECK (institute_id = current_setting('app.institute_id', true)::uuid);
-- no DELETE policy → RLS denies DELETE outright (soft delete is an UPDATE)
```

`current_setting(..., true)` returns `NULL` when unset → the predicate is `NULL` → **deny by default** for any connection that forgot to set tenant context (including PostgREST). Platform tables (`institutes`, `institute_admins`, `number_sequences` for provisioning) instead carry a policy honoring `current_setting('app.role', true) = 'super_admin'`. `audit_logs` policies allow `INSERT` + tenant-scoped `SELECT` only — combined with absent `UPDATE`/`DELETE` grants, append-only is enforced in the engine, not by convention.

---

## 5. Audit logging

ADR-6 fixes the envelope; this section fixes the mechanics.

- **Writer:** `audit(ctx, entry)` in `src/server/services/audit.ts`, called by services **inside the same transaction** as the mutation — an audit write cannot be lost after a commit, and a failed mutation leaves no phantom audit row. `request_id` arrives via `AsyncLocalStorage`; `source` is `'online'` for Server Actions and `'sync'` for rebase handlers; `on_behalf_of` is filled from `ctx.onBehalfOf` (impersonation, or admin adoption of a stranded outbox per sync-decision §7).
- **Coverage (from ADR-6, made concrete):** every tenant-data mutation with `before`/`after` diffs (changed fields only); auth events (§1.7 list, mirrored from `login_history`); permission denials; impersonation start/stop with reason; device registration/revocation; sync-conflict resolutions and held-payment decisions; **PII-bearing report exports** (`reports.export.generated` with row count + filter, not the data); notification dispatch decisions live in the notifications module's own log tables, not here.
- **PII in diffs:** encrypted fields (§6.7) appear in `before`/`after` **masked** (`cnic: "•••••-•••••••-1", changed: true`). The authoritative ciphertext lives in the row; the audit log records *that* it changed and by whom, never the plaintext — otherwise `audit_logs` becomes a second, unencrypted copy of every CNIC edit.
- **Reads are not audited** except exports and any read under impersonation (`act` present) — full read-auditing would drown the table for zero forensic value at this scale.
- **Retention & tamper resistance:** monthly range partitions on `occurred_at` (`pg_partman`); partitions older than 36 months are dumped to object storage (encrypted) then dropped — the only deletion path, per ADR-6. In-engine append-only per §4.3. Hash-chaining rows for cryptographic tamper evidence was considered and rejected: the adversary who can rewrite Postgres history at this deployment (the DB owner) can re-chain too; honest mitigation is the off-site partition archive.
- **Access:** admin-facing audit browser (online-only, per sync-decision §10) at `/settings/security/audit`; super-admin sees platform + impersonation trails in `(platform)/security`.

---

## 6. Security architecture

### 6.1 OWASP Top-10 (2021) mapping

| # | Category | Concrete mitigations in this stack |
|---|---|---|
| A01 | Broken Access Control | Layered §2 (proxy → DAL → services → RLS); data-scoped teacher reads (§3.2); no-delete grants; IDOR nullified by tenant-filter injection + RLS (a foreign `id` yields empty set); route map is never the only check; authz tests per module in CI |
| A02 | Cryptographic Failures | argon2id (§1.1); AES-256-GCM field encryption with keyring + blind indexes (§6.7); Auth.js JWE tokens; TLS everywhere (HSTS §6.3); refresh tokens stored only as SHA-256 hashes; Dexie at-rest crypto per sync spec |
| A03 | Injection | Prisma parameterized queries; `$queryRaw` tagged-template only, `$executeRawUnsafe`/`$queryRawUnsafe` banned by ESLint rule; `set_config` parameterized (§4.2); Zod at every boundary (ADR-9); React auto-escaping; no `eval`/`Function` |
| A04 | Insecure Design | Threat model (§7); append-only money with compensating voids (ADR-6); held-payments policy (sync §6); approval (`A`) permissions for destructive/financial acts; server-allocated receipt numbers |
| A05 | Security Misconfiguration | Exact header set (§6.3); `src/lib/env.ts` Zod fail-fast on boot; deny-by-default RLS GUC (§4.3); PostgREST unused and policy-dead; CI check for RLS coverage; `images.remotePatterns` pinned; no debug endpoints in prod |
| A06 | Vulnerable & Outdated Components | `pnpm` lockfile committed; Dependabot + `pnpm audit --prod` as CI gate (fail on high/critical); Renovate weekly for minor bumps; Next/Auth.js canary-feature usage (`authInterrupts`) tracked in an upgrade log |
| A07 | Identification & Auth Failures | Lockout ladder + rate limits (§6.8); rotation + reuse detection (§1.5); denylist revocation; session management UI; login history with failure capture; zxcvbn + HIBP; no default credentials in seed for prod |
| A08 | Software & Data Integrity Failures | SW update flow never auto-activates mid-queue (sync §8); sync version gate `426` + server-side up-converters (client payloads never rewritten); SMS webhook HMAC verification; CI provenance (GitHub Actions, pinned action SHAs); Zod on AI output before it touches the DB |
| A09 | Logging & Monitoring Failures | `audit_logs` + `login_history`; pino structured logs with `requestId` + redaction (§6.7); Sentry for errors; alert rules: lockout spikes, `refresh_reused`, impersonation start, dead-letter growth, RLS-empty-result anomalies |
| A10 | SSRF | The server fetches only fixed, env-configured origins (SMS provider, AI provider, Upstash); no user-supplied URL is ever fetched; `images.remotePatterns` restricted to the Supabase storage host |

### 6.2 CSRF

- **Server Actions:** Next.js enforces same-origin `Origin`/`Host` checks on action POSTs, and the session cookie is `SameSite=Lax` — a cross-site form or fetch cannot carry the session. We do not add a second token layer to actions; we *do* keep the browser entry points (`form-action 'self'`, §6.3) locked. If a second public domain is ever added, `experimental.serverActions.allowedOrigins` must list it explicitly.
- **Auth.js endpoints:** built-in double-submit CSRF token on the credentials sign-in POST (`__Host-authjs.csrf-token`).
- **Sync Route Handlers:** immune by construction — auth is a Bearer header (never cookies), and handlers reject requests without `Content-Type: application/json`. A cross-site page can neither read nor attach the token.
- **Webhooks (`/api/v1/webhooks/sms`):** no session at all; HMAC signature over the raw body with `SMS_WEBHOOK_SECRET`, timestamp tolerance ±5 min.
- **Exports:** GET, session-authenticated, side-effect-free (audited but not state-changing) — CSRF-irrelevant; download URLs are never signed-long-lived.

### 6.3 XSS defense & response headers (exact set)

React escaping is the first line; `dangerouslySetInnerHTML` is banned by ESLint (one whitelisted exception: the print-stylesheet receipt template, which renders only server-formatted, Zod-validated scalars). Headers are set in `next.config.ts` `headers()` for static/prerendered responses and mirrored in `proxy.ts` for dynamic ones:

```
Content-Security-Policy:
  default-src 'self';
  script-src 'self' 'unsafe-inline';
  style-src 'self' 'unsafe-inline';
  img-src 'self' blob: data: https://<project>.supabase.co;
  font-src 'self';
  connect-src 'self' https://<project>.supabase.co https://*.ingest.sentry.io;
  worker-src 'self';
  manifest-src 'self';
  frame-src 'self' blob:;            /* in-app PDF preview (receipts, papers) */
  object-src 'none';
  base-uri 'self';
  form-action 'self';
  frame-ancestors 'none';
  upgrade-insecure-requests
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
Cross-Origin-Opener-Policy: same-origin
```

**The `'unsafe-inline'` script-src trade-off, stated honestly.** Nonce-based CSP (`'strict-dynamic'`) is the stronger design, but a per-request nonce forces every page dynamic — which defeats `cacheComponents` static shells *and* the Serwist-precached PWA shell (a cached HTML document cannot receive a fresh nonce; a reused nonce is no nonce). Hash-based CSP cannot cover RSC flight inline scripts whose content varies per response. So the PWA constraint forces the choice: `script-src 'self' 'unsafe-inline'`, which still blocks external script injection and plugin content, with compensating controls: React escaping + the `dangerouslySetInnerHTML` ban (removes the inline-injection sink), Zod on all inputs, `connect-src` allowlist (limits exfil paths), and `Content-Security-Policy-Report-Only` with a stricter candidate policy reporting to Sentry so we measure before tightening. Revisit when Next ships static-shell-compatible script hashing (Open questions).

### 6.4 SQL injection stance

Single sentence of policy, enforced three ways: **no SQL string concatenation exists in this codebase.** (1) All data access goes through Prisma's query builder; (2) the rare raw need (reports aggregation) uses `$queryRaw` tagged templates, which parameterize interpolations — the `Unsafe` variants are ESLint-banned (`no-restricted-syntax`) and grep-gated in CI; (3) RLS + least-privilege grants bound the blast radius of a hypothetical miss. LIKE-pattern inputs are escaped via a `src/lib/db-like.ts` helper before binding.

### 6.5 Cookie configuration (exact)

| Cookie | Flags | Purpose |
|---|---|---|
| `__Secure-authjs.session-token` | `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` | JWE session (both token tiers inside) |
| `__Host-authjs.csrf-token` | `HttpOnly; Secure; SameSite=Lax; Path=/` | Auth.js CSRF double-submit |
| `__Secure-authjs.callback-url` | `HttpOnly; Secure; SameSite=Lax; Path=/` | Auth.js internal |

No other cookies exist. The sync bearer lives in memory + `session_cache` (IndexedDB), never in a cookie — deliberately, so the service worker path and CSRF posture stay clean. `SameSite=Lax` (not `Strict`) so a link into the app from an SMS doesn't land logged-out; `Lax` still blocks cross-site POST.

### 6.6 Secrets management

All secrets are Vercel encrypted env vars (Production/Preview/Development scoped, marked *Sensitive* so they are write-only in the dashboard); local dev uses `vercel env pull` into `.env.local` (gitignored). `src/lib/env.ts` Zod-parses the full set at boot and fails fast on any absence/malformation — a deploy with a missing secret never serves traffic.

| Secret | Purpose | Rotation |
|---|---|---|
| `AUTH_SECRET` | JWE encryption for session/sync tokens | Quarterly + on suspicion. Auth.js accepts an **array** of secrets — deploy `[new, old]`, retire `old` after 30 days (the absolute session lifetime means older tokens age out) |
| `DATABASE_URL` | `app_runtime` @ pooled 6543 | On credential suspicion; rotate role password, redeploy |
| `DIRECT_URL` | `app_migrator` @ 5432 (CI only) | Same; stored as GitHub Actions secret, not in Vercel prod |
| `FIELD_KEYS` | JSON keyring `{ "k2": "<base64 32B>", "k1": … }`, active kid first | Annual; new kid → lazy re-encrypt on write, background job re-wraps stragglers (§6.7) |
| `BLIND_INDEX_KEY` | HMAC key for searchable hashes | **Effectively non-rotatable without full re-index** — documented, sized 32 B, stored nowhere else |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | Rate limits, denylist, locks | Quarterly |
| `SMS_PROVIDER_API_KEY`, `SMS_WEBHOOK_SECRET` | SMS send + webhook HMAC | Per provider policy / quarterly |
| `AI_API_KEY` | Paper generation | Quarterly |
| `CRON_SECRET` | Authenticates Vercel Cron → job Route Handlers | Quarterly |

Rotation is a checklist in the deployment doc; departures of anyone with Vercel access trigger the full list. No secret ever reaches the client bundle (`NEXT_PUBLIC_` prefix audit in CI).

### 6.7 Field-level protection — CNIC/B-Form, phones, salaries

**Decision: application-layer AES-256-GCM** in `src/server/security/field-crypto.ts` (Node `crypto`), not pgcrypto. Ciphertext format `v1.<kid>.<iv>.<tag>.<ct>` (base64url) in `text` columns. **Rejected — pgcrypto:** the key must travel into SQL, where it can surface in `pg_stat_statements`/logs and is visible to the DB host; app-layer keeps keys exclusively in the app process. **Rejected — relying on disk-level encryption alone:** Supabase encrypts at rest, but that protects stolen disks, not SQL-level exfiltration (the actual threat: a leaked read credential or an RLS bug dumping 5,000 CNICs).

| Column set | Stored as | Search support | Display rule |
|---|---|---|---|
| `students.cnic_enc` / `b_form_enc`, `guardians.cnic_enc`, `teachers.cnic_enc` | ciphertext | `cnic_hash` = HMAC-SHA256(`BLIND_INDEX_KEY`, normalized value) — exact-match blind index, partial-unique per institute | Masked everywhere (`•••••-•••••••-3`) except the profile edit form for roles with `update`; reveal is a render, not an extra permission |
| `guardians.phone_enc` (all numbers), `students.emergency_phone_enc` | ciphertext | `phone_hash` blind index (exact match); `phone_last4 char(4)` plaintext for list display | Lists/exports show `03••-•••••12`; full number on profile + at SMS dispatch (server-side) |
| `teachers.salary_paisa` and salary history | **not encrypted** — plain `BIGINT` (aggregations need it) | — | RBAC-fenced: admin only; excluded from teacher/receptionist pull buckets |

Rules: repositories decrypt only for authorized scopes; **pull responses carry plaintext over TLS and the client re-encrypts into Dexie** per sync-decision §7 (server ciphertext is never shipped — device keys differ); pino logger config redacts `*.cnic*`, `*.phone*`, `*.password*`, `Authorization` on every log line; audit diffs mask per §5; CSV/Excel exports mask unless the exporting admin explicitly toggles "include full identifiers", which is itself audited.

### 6.8 Rate limiting, lockout, brute force

`@upstash/ratelimit` sliding windows (Redis), enforced in the Route Handler / Server Action entry, **after** cheap request validation, **before** any DB work. Responses: HTTP `429` + `Retry-After` with envelope code `RATE_LIMITED` (retryable class per ADR-9, so the sync client backs off instead of dead-lettering).

| Surface | Limit | Key |
|---|---|---|
| Credentials login | 5/min, 20/h | IP · and 10/h per identifier hash |
| `POST /api/v1/auth/token` | 10/min | `sid` |
| `sync/push`, `sync/pull` | 60/min sliding | `deviceId` (per sync spec, plus the per-device push lock) |
| `sync/bootstrap` | 10 / 15 min | `deviceId` |
| `sync/register-device` | 5/day | `userId` |
| Mutating Server Actions (global) | 120/min | `userId` |
| SMS-triggering actions | institute-level caps (notifications doc owns numbers) | `instituteId` |
| Report exports | 10/h | `userId` |

**Lockout ladder** (Redis counters `authfail:id:<hash>` and `authfail:ip:<ip>`, reset on success): 5 consecutive failures → 15-minute lock; 10 → 1 hour + in-app notification to the institute admin; 20 in 24 h → locked pending admin unlock (`login_history: lockout`). Lockout responses are indistinguishable from bad-password responses (`AUTH_INVALID_CREDENTIALS`) to avoid oracle behavior, except to the admin UI. Argon2id itself (~100 ms/verify) throttles offline cracking of a stolen hash dump. Note: password login requires connectivity by design; *offline* re-entry to an unlocked device session is the sync spec's PIN, which never touches these counters.

### 6.9 Local-device data security

Owned by sync-decision §7; binding facts restated for completeness, not re-decided: sensitive columns AES-GCM-encrypted in Dexie with a data key wrapped by a PBKDF2 (310k-iteration) key from a 6-digit app PIN; 12-hour idle re-lock; per-user outbox namespaces on shared devices; role-scoped minimal mirror as the primary exposure bound; `sync_devices.revoked_at` remote purge; the honest limit — this deters shared-device snooping, not forensic extraction from an unlocked phone.

### 6.10 Backups / DR

Owned by the deployment architecture document. Security-relevant requirements it must satisfy: Supabase PITR ≥ 7 days; nightly logical dumps to an object store **in a separate cloud account** (a compromised Vercel/Supabase credential must not reach backups); backup encryption at rest with keys outside Supabase; quarterly restore drills including an RLS smoke test on the restored copy; audit-log partition archives (§5) included in the backup catalog.

---

## 7. Threat model — top 8

| # | Threat | Vector | Mitigations (layered) |
|---|---|---|---|
| T1 | Cross-tenant data access | IDOR on ids; missed tenant filter; malicious admin probing another institute | Prisma extension injects `institute_id` on every query (ADR-2); RLS deny-by-default GUC policies (§4.3); UUIDv7 ids are unguessable in practice but never relied on; CI test: RLS coverage on all tenant tables; per-tenant cache keys (§2.2) |
| T2 | **Malicious/tampered offline client** forging mutations | Hand-crafted push payloads: inflated permissions, altered `amountPaisa`, others' entity ids | Server trusts *nothing* from the device: every mutation re-runs Zod + `requirePermission` + scope assertions + business rules against current state in a rebase handler (sync §5); semantic mutations, never blind row writes; fee amounts revalidated against `fee_structures`/invoices server-side; deterministic rejections dead-letter with full payload for forensics |
| T3 | **Replayed sync payloads** | Re-sent push batches (accidental retry or deliberate replay to double-book cash) | `(deviceId, mutationId)` idempotency returns the stored result verbatim — same receipt number, no second charge (sync §6); per-device FIFO watermark rejects out-of-order/gapped sequences (`409 SYNC_SEQUENCE_GAP`); `paymentId` UUID uniqueness as second guard; 15-min device-bound bearer (`aud:'sync'`, `did`) limits token replay window |
| T4 | **Stolen/lost device** with offline data + queued cash records | Physical theft of a receptionist tablet | PIN-wrapped Dexie encryption + 12 h re-lock; role-scoped mirror (no marks/salaries on reception devices); admin device dashboard staleness alerts; `revoked_at` → purge at next contact; provisional receipts reconcilable by QR/UUID and voidable (sync §9); 14-day grace bounds token usefulness; denylist kills the session server-side immediately |
| T5 | Credential stuffing / brute force | Password spraying on `/login`; targeted guessing of an admin account | argon2id cost; IP + identifier rate limits and lockout ladder (§6.8); uniform error responses; `login_history` failure capture + admin alerting on spikes; zxcvbn/HIBP reduce guessable passwords; no OAuth = no provider-side confusion |
| T6 | Session token theft | XSS exfil (cookie is HttpOnly → residual risk is bearer-in-memory), shoulder-surfed device, leaked logs | HttpOnly/Secure/SameSite cookies (§6.5); CSP + escaping + sink ban (§6.3); 15-min access tier; rotation with reuse detection revokes the family (§1.5); `jti`/`sid` denylist for immediate kill; logger redacts `Authorization`; sync bearer is device-bound |
| T7 | Insider misuse | Receptionist pocketing cash then voiding/deleting the payment; teacher browsing other classes' data or another teacher's salary | Append-only financial tables + admin-only `fees:approve` voids (ADR-5/6); **no `DELETE` grant** at the DB layer; every void audited with actor + reason; teacher scope assertions + scoped pull buckets (§3.2); salary fields RBAC-fenced and absent from non-admin mirrors; audit browser + login history give the owner detection, not just prevention |
| T8 | **Stale offline client** | 3-week-old client pushing outdated op schemas; role-changed user replaying pre-demotion writes; stale SW serving a broken app | Version gate: `schemaVersion`/`clientBuild` on every request, `426 SYNC_UPGRADE_REQUIRED` freeze (sync §8); server-side up-converters (2 generations, ≥ 30 days) — client payloads never rewritten; `SYNC_SUPERSEDED` quarantine, never silent drops; re-authorization at replay uses *current* role (demotion → `PERM_FORBIDDEN` dead letters); `scopeVersion` bump forces bucket reset on assignment change; SW update flow waits for outbox flush and never auto-activates mid-queue |

---

## Open questions

1. **Self-service password reset via SMS OTP** — deferred in §1.1 (admin-mediated resets at launch). Product owner should confirm this is acceptable for institute *admins* themselves, whose reset path is currently "contact super admin". If not, the notifications module needs an OTP flow with its own rate/abuse limits.
2. **`experimental.authInterrupts` is canary-gated** in Next 16.2. If it destabilizes on a future upgrade, the fallback is conventional `redirect('/login')` / rendered 403 components — mechanical change, same layer boundaries. Flagging so the roadmap doc tracks it as an upgrade-risk item.
3. **CSP hardening** (§6.3): revisit `script-src 'unsafe-inline'` when Next provides static-shell-compatible script hashes or a nonce story that survives SW-precached HTML. The Report-Only candidate policy should be running from launch so we have data.
4. **Fail-open window for reads during a Redis outage** (§1.5, ≤ 15 min for a revoked token): confirm the owner accepts this availability/security trade, or fund the alternative (deny-all on Redis outage = full app outage whenever Upstash blips).
5. **`BLIND_INDEX_KEY` non-rotatability** (§6.6): rotating it requires decrypt-and-re-HMAC over all indexed PII. Acceptable as documented, or should we build key-versioned blind indexes (`cnic_hash_k1`, `cnic_hash_k2`) now? Recommend deferring; noting the cost grows with data volume.
6. **Login history retention (400 days)** was chosen for pattern analysis across academic years; confirm against any local data-protection expectations for staff PII (IPs are personal data).
