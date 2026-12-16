# Sync Proposal A — Row-Versioned Delta Sync with Server-Authoritative Rebase

**Approach:** Replicache/PowerSync-style pull/push with cursors, hand-rolled as Next.js 16.2 Route Handlers. Clients push *semantic mutations* (not raw row images); the server **rebases** each mutation against current authoritative state and re-executes business rules. Clients pull row-versioned deltas behind a per-institute cursor. Mutable data resolves via **field-level last-writer-wins (HLC)**; financial data is **append-only and never LWW'd**.

---

## 1. Client-side storage: Dexie on IndexedDB

**Chosen:** `dexie` (+ `dexie-react-hooks`) over IndexedDB.
**Rejected:** SQLite-wasm on OPFS (`wa-sqlite`, `sqlocal`).

| Criterion | Dexie/IndexedDB | SQLite-wasm/OPFS |
|---|---|---|
| Cross-origin isolation | Not required | Needs COOP/COEP headers for SAB mode; conflicts with third-party embeds and complicates Vercel header config |
| iOS Safari reliability | Mature | OPFS write locks flaky in older WebKit; single-tab restrictions |
| Multi-tab | Native (Dexie `liveQuery` + BroadcastChannel) | Needs a Web Locks-based single-writer arbiter |
| Team cost | TS-first, tiny API, versioned migrations built in | WASM bundle (~1 MB), custom migration story |
| Query power | Indexed lookups only | Full SQL |

An academy device holds thousands of rows, not millions; we never need offline `JOIN`-heavy analytics (reports are online features). Dexie's indexed lookups cover every offline screen (student search by name/roll, today's attendance sheet, a student's ledger). The complexity SQLite buys is not needed; the deployment friction it costs is real.

**Local schema = Postgres subset + sync columns, minus server-only concerns.** Same table and column names as Prisma (`students`, `guardians`, `fee_invoices`, `fee_payments`, `attendance_sheets`, `attendance_entries`, `expenses`, `receipt_counters` is server-only and *not* mirrored). Differences:

- Every synced table gains: `row_version` (server-assigned bigint, `0` for unsynced local rows), `hlc` (last-write hybrid logical clock string), `deleted_at`.
- Mutable master tables additionally mirror `field_hlc` (JSON map `field → hlc`).
- Client-only tables: `outbox` (`mutation_id` auto-increment PK, `name`, `args`, `hlc`, `state: pending|inflight|dead`, `error`), `sync_state` (singleton: `cursor`, `deviceId`, `deviceCode`, `scopeVersion`, `schemaVersion`, `lastServerAck`), `session_cache`, `dead_letters`.
- No FK enforcement locally; referential integrity is validated on server rebase.

All primary keys are **UUIDv7 generated client-side**, so offline inserts need no ID negotiation and index locality on Postgres stays good.

## 2. Sync metadata

**Per-row (server, all synced tables):**

| Column | Type | Purpose |
|---|---|---|
| `id` | uuid (v7) | Client-generatable PK |
| `institute_id` | uuid | Tenant scoping + RLS |
| `row_version` | bigint | Global pull ordering; assigned by trigger from `sync_row_version_seq` |
| `hlc` | text | `<unixMillis>:<counter>:<deviceCode>` of last write |
| `field_hlc` | jsonb | Mutable-master tables only; per-field HLC for field-level LWW |
| `deleted_at` | timestamptz | Soft delete = tombstone (rows in sync scope are never hard-deleted) |

**Row-version correctness without CDC:** trigger-assigned sequence values can commit out of order, letting a pull cursor skip rows. Fix: every write to synced tables (push apply *and* online Server Actions, both funneled through the DAL) takes `pg_advisory_xact_lock(hashtext(institute_id::text))`, serializing commits per institute so `row_version` is commit-ordered per tenant. Trade-off: per-institute write throughput is serialized — trivially acceptable at academy scale (tens of writes/minute), and it buys us a dead-simple, gap-safe cursor. **Rejected:** logical-replication CDC (PowerSync-style) — needs an always-on consumer, which Vercel + Supabase alone don't give us cheaply.

**Server sync tables:**

| Table | Key fields | Purpose |
|---|---|---|
| `sync_devices` | `id`, `device_code` (4-char, unique per institute), `user_id`, `institute_id`, `last_mutation_id` bigint, `client_schema_version`, `last_seen_at`, `revoked_at` | Idempotency watermark + fleet visibility + remote revocation |
| `sync_mutation_log` | `(device_id, mutation_id)` unique, `name`, `args`, `result`, `applied_at` | Audit + exactly-once dedupe + replay forensics |
| `sync_scope_versions` | `user_id`, `scope_version` | Bumped when role/class assignments change → forces bucket resync |
| `institute_counters` | `institute_id`, `receipt_seq`, `admission_seq` | Gap-free business numbering (see §4d) |

Tombstones are just soft-deleted rows with bumped `row_version`; the pull protocol carries them like any change, and clients delete locally when `deleted_at` is set.

## 3. Push/pull protocol (Route Handlers)

All under `src/app/api/sync/`, plain HTTP + Zod-validated JSON, JWT in `Authorization` header (no cookies → SW-friendly). GET route handlers are dynamic by default in 16.2; sync endpoints must never be cached, so both are POST and read the body — no `'use cache'` anywhere near them.

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/sync/register-device` | POST | Issue `deviceId` + `deviceCode`; body `{ platform, appVersion }` |
| `/api/sync/push` | POST | Apply ordered mutations |
| `/api/sync/pull` | POST | Return row deltas since cursor |

**Push request:**

```jsonc
{
  "deviceId": "…", "schemaVersion": 7,
  "mutations": [
    { "id": 4102, "name": "recordFeePayment", "hlc": "1753500000123:2:K7QX",
      "args": { "paymentId": "uuidv7", "invoiceId": "…", "amountPkr": 3500,
                "provisionalReceiptNo": "P-K7QX-000123", "changedFields": null } }
  ]
}
```

**Push semantics:**
- `mutation_id` is a **gap-free per-device monotonic counter** (Dexie auto-increment). Server applies strictly in order inside one transaction per mutation; `id ≤ sync_devices.last_mutation_id` → skip (already applied, **idempotency key = `(deviceId, mutationId)`**); `id > last + 1` → reject batch with `409 { expected }`, client resends from the gap. This is exactly Replicache's ordering guarantee.
- Batch cap: 200 mutations or 800 KB (mind `experimental.serverActions.bodySizeLimit` doesn't apply here — Route Handlers, but Vercel's 4.5 MB body limit does).
- Each mutation is a **named server-side rebase function** (`recordFeePayment`, `upsertStudent`, `markAttendance`, …) that re-runs authz + business validation against *current* server state — never a blind row write.
- Response: `{ lastMutationId, results: [{ id, status: "applied"|"skipped"|"rejected", error?, effects? }] }`. `effects` returns server-assigned values (e.g. final receipt number) so the client can rebase immediately without waiting for a pull.

**Pull request/response:**

```jsonc
// req
{ "deviceId": "…", "schemaVersion": 7, "cursor": "184223", "scopeVersion": 12 }
// res
{ "cursor": "184307", "scopeVersion": 12, "resetBuckets": [],
  "lastMutationId": 4102, "minSchemaVersion": 6, "hasMore": false,
  "changes": { "students": [ /* full row images incl. tombstones */ ], "fee_payments": [ … ] } }
```

- Cursor = last `row_version` seen; query per bucket: `WHERE institute_id = $1 AND row_version > $cursor AND <bucket predicate> ORDER BY row_version LIMIT 2000`, `hasMore` pages until drained. Composite index `(institute_id, row_version)` on every synced table.
- `lastMutationId` lets the client prune its outbox (Replicache pattern: outbox entries ≤ ack are deleted).
- **Buckets (partial sync per role)**, computed server-side from the JWT — the client never chooses its scope:

| Role | Buckets |
|---|---|
| All | institute settings, classes/sections/batches, subjects, fee structures, announcements targeted at them |
| Receptionist | all students + guardians + invoices + payments + receipts + expenses of the institute |
| Teacher | students, attendance, tests, marks **only for assigned (class, section, batch) groups**; own profile + salary slips |
| Admin | everything in institute |

- If client `scopeVersion` < server's (assignment changed), response sets `resetBuckets` and the client drops + refetches those tables from cursor 0 for the affected bucket. Simpler and rarer than computing precise evictions.

**Sync loop:** push-then-pull, triggered by `online` events, Background Sync registration where supported, visibility change, and a 60 s timer while online. Local UI reads Dexie only (via `liveQuery`); the server is never on the read path for offline-capable screens.

```mermaid
sequenceDiagram
  participant C as Client (Dexie)
  participant P as POST /api/sync/push
  participant L as POST /api/sync/pull
  C->>P: mutations 4101..4108 (deviceId, ordered)
  P->>P: per mutation: advisory-lock(institute) → rebase fn → bump row_version → log
  P-->>C: lastMutationId=4108, effects (receipt_no=2026-000891)
  C->>L: cursor=184223, scopeVersion=12
  L-->>C: changes since 184223 (incl. own writes, canonical form), cursor=184307
  C->>C: apply deltas, prune outbox ≤4108, reconcile provisional receipts
```

## 4. Conflict detection & resolution per entity category

| Category | Detection | Resolution |
|---|---|---|
| (a) Financial events | none needed — append-only | Insert-only; duplicates via idempotency; over-allocation via rebase guard |
| (b) Mutable master data | per-field HLC comparison | Field-level LWW; untouched fields never clobbered |
| (c) Attendance (singleton/day) | unique key on sheet; per-entry HLC | Sheet upsert + per-student-entry LWW merge |
| (d) Receipt numbers | n/a | Provisional device numbers → server sequence at apply time |

**(a) Fee payments & expenses — append-only events.** `fee_payments` and `expenses` rows are immutable after insert; corrections are compensating events (`payment_reversals` with reason + authz), giving a clean audit trail. Two receptionists inserting different payments for the same student is *not* a conflict — both cash amounts physically exist and both events are kept. The rebase function `recordFeePayment` allocates the payment against open invoices; **allocations can never exceed an invoice's balance** — the surplus books to `student_credits` (advance) and emits a `duplicate_payment_review` notification to Admin linking both receipts. Client-side soft guard: the entry form warns if the local ledger already shows the period cleared. *Exact* duplicates (retries, double-taps) never reach business logic — `(deviceId, mutationId)` dedupe kills them.

**(b) Student/teacher profile edits — field-level LWW.** `upsertStudent` mutations carry `changedFields: string[]` plus the mutation HLC. Rebase compares HLC per changed field against `field_hlc[field]`; newer wins, older is dropped *per field*. Receptionist A fixing the phone number offline and Receptionist B fixing the address offline both survive. HLC (physical ms, logical counter, deviceCode tiebreak) gives total order even with clock skew, and the server **clamps the physical component to `serverNow ± 5 min`** at apply time so a device with a wrong clock can't win every conflict for a month.

**(c) Attendance — singleton per class-section-day, exception-based.** Server: `attendance_sheets` with `UNIQUE (institute_id, class_id, section_id, batch_id, date)`; `attendance_entries` with `UNIQUE (sheet_id, student_id)`. Only exceptions are stored (absent/late/leave/half-day); *no entry = present*. Correcting someone back to present writes an explicit `status='present'` **override entry** (not a delete), so the correction syncs and wins by HLC. `markAttendance` rebase: upsert sheet on the natural key (two offline markers converge on one sheet regardless of client UUIDs — server returns the canonical `sheet_id` in `effects`); merge entries with per-entry HLC LWW. Result: teacher marks 3 absentees, receptionist marks 2 others → union of 5; both mark the same student differently → later HLC wins, earlier version visible in the audit log. Teacher attendance uses the identical mechanism keyed on `(institute_id, date, teacher_id)`.

**(d) Receipt numbers — provisional-then-official.** Policy, exactly:

1. At device registration the server issues a 4-char `device_code` (e.g. `K7QX`).
2. Offline, a payment gets `provisional_receipt_no = "P-" + deviceCode + "-" + zeroPad(localSeq, 6)` → `P-K7QX-000123`. Printed offline receipts show this number, the payment UUID as a QR code, and the line *“Provisional receipt — official number issued on sync.”*
3. On push, `recordFeePayment` allocates the official number inside the apply transaction: `UPDATE institute_counters SET receipt_seq = receipt_seq + 1 … RETURNING` under the institute advisory lock → **gap-free, strictly sequential per institute**, ordered by server apply time. Both numbers persist (`receipt_no`, `provisional_no`) for audit cross-reference; reprints show the official number.
4. **Rejected:** per-device pre-allocated ranges — they leave permanent gaps when devices die (auditors in this market expect contiguous receipt books), they exhaust mid-offline-day, and they leak device count into the numbering.

## 5. Auth while offline

- Auth.js (NextAuth v5) issues a 15-minute access JWT + rotating refresh token, **30-day absolute lifetime** — deliberately ≥ 2× the supported **14-day offline-work window**.
- On successful login the client stores a `session_cache` record (userId, role, permissions snapshot, `offlineGraceUntil = now + 14d`). While offline, the app trusts this cache; expiry of the *access token* offline is irrelevant (no server calls happen).
- **Refresh token expires while offline:** nothing is lost. Past `offlineGraceUntil` the app drops to **read-only lock** (no new outbox writes); the outbox and local DB are preserved. On reconnect the user logs in again; if the same `userId` returns, sync resumes and the outbox drains. A *different* user logging in on the device gets their own scope; the prior user's outbox stays quarantined until that user next authenticates.
- Honest caveat: any offline lock is deterrence, not cryptography — code on the device can be inspected. Real protection: sensitive PII columns (CNIC/B-Form, phone numbers, addresses) are stored AES-GCM-encrypted in Dexie; the data key is wrapped by a key derived (PBKDF2, 310k iterations) from a 6-digit **app PIN** set at device registration, and lives only in memory after unlock. Fee amounts and names remain plaintext for search — a stolen unlocked device still leaks those; we accept this and mitigate with `revoked_at` remote wipe: a revoked device's next request returns `401 device_revoked` and the client purges IndexedDB.
- The proxy (formerly middleware) in `proxy.ts` does only optimistic redirect checks; every sync Route Handler re-verifies the JWT and permissions in the DAL, per the Next.js 16 auth guidance.

## 6. PWA updates, schema migrations, version gates

- **Serwist** (`serwist` + `@serwist/next`'s injectManifest mode, or hand-rolled registration if the plugin lags 16.2): precache the app shell, CacheFirst for hashed assets, an offline fallback document for navigations. Data never flows through the SW — screens read Dexie.
- **SW update flow:** new SW installs and *waits* (no auto `skipWaiting`). The app shows an “Update ready” toast; on accept it (1) attempts an outbox flush if online, (2) messages `SKIP_WAITING`, (3) reloads. Updates are therefore never applied mid-write.
- **Local migrations:** Dexie versioned upgrades (`db.version(8).stores(…).upgrade(tx ⇒ …)`) run at boot before the sync loop starts; `sync_state.schemaVersion` records the current local schema.
- **Server gate:** every push/pull carries `schemaVersion`; the server holds `MIN_CLIENT_SCHEMA`. Below it → `426 Upgrade Required` + `{ minSchemaVersion }`; the client freezes *new* writes, keeps the outbox intact, force-checks the SW update, migrates Dexie, then resumes.
- **Stale queued writes after a breaking deploy:** mutation names are versioned (`recordFeePayment@2`); the server keeps handlers for the previous schema generation, and **deploy discipline mandates `MIN_CLIENT_SCHEMA` may only be raised after ≥ 14 days (the offline window) plus fleet confirmation via `sync_devices.last_seen_at`**. If a client is stranded beyond that anyway, the *new* client bundle ships pure `upgradeOutboxEntry(old → new)` functions that rewrite queued args during the Dexie migration — queued fee payments are never dropped; at absolute worst a mutation lands in the dead-letter UI for manual re-entry with all data visible.

## 7. Failure modes & recovery

| Failure | Behavior |
|---|---|
| Interrupted push/pull | Everything is idempotent + resumable: push replays dedupe on `(deviceId, mutationId)`; pull re-reads from last committed cursor. No partial-batch corruption — each mutation is its own transaction and `last_mutation_id` advances with it. |
| Clock skew | Ordering never depends on wall clocks: push order = device sequence, pull order = `row_version`, receipt order = server apply time. HLC physical component is clamped to `serverNow ± 5 min` on apply, so skewed devices can't dominate LWW. |
| Device loss/theft | Server is source of truth for all synced data; unsynced work is lost and *visible*: Admin dashboard lists devices with `last_seen_at` staleness and pending-mutation heuristics. Provisional receipts from a dead device that never sync are voidable by Admin (the QR/UUID on the paper receipt lets the office reconcile a customer-presented provisional slip manually). `revoked_at` triggers remote purge on next contact. |
| Storage eviction | Call `navigator.storage.persist()` at install (near-guaranteed for installed PWAs on Chromium); monitor `storage.estimate()` and warn at 80%. The outbox is small (KBs); eviction risk is mainly the mirrored dataset, which is re-pullable. Aggressive sync scheduling keeps the at-risk unsynced window short. |
| Poison mutation | A mutation rejected deterministically (validation/authz, not transient) is recorded in `sync_mutation_log` with `status='rejected'`, **`last_mutation_id` still advances** (Replicache's rule — the queue must not wedge), and the client moves it to `dead_letters`, surfaced as a red badge with full payload + reason for re-entry. Transient errors (5xx, deadlock) do *not* advance the watermark and retry with exponential backoff + jitter, capped at 24 h intervals. |
| Concurrent tabs | Dexie handles multi-tab reads; the sync loop runs under a Web Locks `sync` lock so only one tab pushes. |

## 8. Why this approach wins — and honest weaknesses

**Why it wins.** It is the only battle-tested pattern (Replicache, PowerSync, Linear's sync) that fits **Vercel + Supabase + Upstash with zero extra services**: stateless Route Handlers, one Postgres, cursors instead of CDC infrastructure. Server-authoritative rebase keeps *all* business rules (allocation limits, receipt sequences, permission checks) in one place on the server — the client is never trusted to have resolved anything. Semantic mutations make financial intent explicit and auditable (`sync_mutation_log` is a free forensic ledger). Per-category conflict rules match the domain instead of forcing one merge strategy everywhere. And every piece is boring, inspectable Postgres + TypeScript a small team can debug at 2 a.m.

**Honest weaknesses.**

1. **We are hand-rolling a sync engine.** Replicache's team spent years on edge cases (cursor races, tab coordination, partial pulls). Budget 3–4 weeks of focused work plus a simulation test harness (randomized concurrent-device property tests) or this will bite. This is the single biggest risk of the proposal.
2. **Field-level LWW silently drops data** when two users edit the *same field* offline. The audit log preserves the loser, but nobody is prompted to merge. Acceptable for phone-number-grade data; it would not be acceptable for rich text (we have none).
3. **Per-institute advisory lock serializes writes.** Fine at 5,000 students; at 50,000 across busy branches, the lock (and trigger-based versioning generally) becomes the bottleneck and the escape hatch is CDC/logical replication — i.e., adopting PowerSync or building a replication consumer, a real migration.
4. **Full-bucket reset on scope change is crude** — a teacher reassigned mid-term re-downloads their buckets. Rare and bounded (a few MB), but wasteful.
5. **Pull payloads are full row images**, not column deltas — simpler, but heavier on very wide rows over 2G/3G connections common in the target market. Mitigation (gzip via Vercel, 2000-row pages) helps; true column-delta encoding is future work.
6. **IndexedDB write throughput** (~1–5k rows/s) makes the *first* full sync of a large institute take tens of seconds; needs a progress UI, and is another reason the SQLite-wasm option stays on the shelf rather than in the trash.
