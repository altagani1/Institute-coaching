# Sync Decision — Definitive Offline-First Sync Specification

**Status:** Accepted · **Date:** 2026-07-26 · **Owns (per 00-foundations):** offline business-number allocation (ADR-3), `version`/conflict semantics (ADR-6), outbox/replay behavior. All other architecture documents must conform to this spec.

---

## 1. Verdict

**Winner: Proposal A (row-versioned delta pull + server-authoritative semantic-mutation push), with three policy grafts from B and C.**

### Scorecard

| Criterion | A — row-versioned rebase | B — op/event log | C — hybrid |
|---|---|---|---|
| 1. Correctness under concurrent offline writes (money, receipts, attendance singleton) | **4** — append-only money, rebase guards, per-field LWW; but auto-crediting a suspected duplicate mints an official receipt for money that may be refunded | **5** — `needs_review` hold: suspect payment persisted but consumes **no** receipt number, no allocation | **3** — whole-row LWW silently loses disjoint concurrent field edits; duplicates auto-credited |
| 2. Implementability (1–2 devs; Vercel + Supabase + Upstash) | **4** — generic row pull, one schema (mirror = Postgres subset), Replicache-proven shape; hand-rolled-engine risk | **2.5** — denormalized pull projections are a *second schema* touched by every migration; every master-data edit needs a hand-written command; per-field merge underspecified (nothing reconstructs "fields untouched since `base_version`") | **4** — smallest surface, still hand-rolled, two code paths |
| 3. Robustness to app updates / schema evolution | **3** — client-side rewrite of queued **financial** mutations during a Dexie migration is the scariest line in any proposal | **5** — stable intents + server-side up-converters | **4** — server up-converters + `superseded` quarantine |
| 4. User experience (latency, partial sync per role, storage) | **4** — role buckets, paged pulls, `liveQuery` reads; full row images heavier on 2G | **4** — pre-shaped projections read nicely; otherwise equivalent | **3.5** — poll-only freshness; whole-row conflicts surface more often |
| 5. Auditability & debuggability | **4** — mutation log is a forensic ledger; LWW losers only in audit log | **5** — op log *is* the audit log; re-replay by `op_id` after a server bug fix | **4** — event log = audit log; explicit conflict archive |

B wins the arithmetic. **We still choose A's chassis, deliberately:** the criteria are not additive. Criterion 2 is *gating* for a 1–2 person team — B's deficits (projection layer as a second schema, no generic lever for master-data edits, underspecified field merge) are **structural**; fixing them turns B into A. A's deficits (duplicate-payment policy, client-side outbox rewrite) are **policies**, swappable in an afternoon of spec work. C is the runner-up on simplicity but its whole-row LWW is a correctness regression we will not accept for a system where two receptionists routinely edit the same student offline.

### Grafted ideas (binding)

| # | Graft | From | Replaces in A | Why |
|---|---|---|---|---|
| G1 | **Held payments (`needs_review`)**: a suspected cross-device duplicate payment is persisted but consumes no receipt number, gets no invoice allocation, and raises an admin resolution task | B §4a | "book surplus to `student_credits` + notify" | Never issue an official, gapless receipt number for money that may be refunded; voided duplicates can never create sequence gaps |
| G2 | **Server-side op-schema up-converters** (last 2 generations, ≥30 days) + `SYNC_SUPERSEDED` dead-letter quarantine; queued mutations are **never rewritten client-side** | B §6 + C §6 | client-side `upgradeOutboxEntry` rewrite | The server owns interpretation of intents; rewriting queued financial payloads on-device during a migration is unauditable at the fleet's version spread |
| G3 | **Capture-only auth grace** + explicit **`/bootstrap` endpoint** and **`epoch`** counter: past the 14-day offline window, fee and attendance writes still queue behind a re-login banner; all else read-only | C §5, §3 | hard read-only lock; implicit "pull from cursor 0" bootstrap | Never lose a cash collection over a token — server re-authorization at replay (already in A) is the real gate; `epoch` makes tombstone compaction safe |

Minor adoptions: C's `institute_sync_counters` row-lock counter for `row_version` (simpler than A's advisory lock + global sequence, same per-tenant serialization, gap-free by construction); B/C's first-class `sync_conflicts` archive with an admin review surface (A relegated LWW losers to the audit log); C's per-entity poison-chain parking.

---

## 2. Local database

**`dexie` v4 + `dexie-react-hooks` on IndexedDB** (unanimous across proposals; ratified). **Rejected:** SQLite-wasm/OPFS — COOP/COEP headers clash with a Vercel-hosted PWA, ~1 MB wasm hurts fast loads, OPFS is flaky on the cheap hardware receptionists use, and no offline screen needs JOINs (every read is a single-index lookup). **Rejected:** raw IndexedDB — Dexie's `db.version(n).stores().upgrade()` is exactly the local-migration primitive §8 requires.

Code lives in `src/offline/` (per 00-foundations): `db.ts` (schema), `outbox.ts`, `sync-client.ts`, `hlc.ts`, `crypto.ts`, `sw.ts` (Serwist source).

**Local mirror = normalized Postgres subset** — same table and column names as Prisma `@@map` output. No FK enforcement locally; integrity is validated at server rebase. UI reads Dexie only (`useLiveQuery`); the server is never on the read path of an offline-capable screen. Optimistic rows carry `_pending: true` and are replaced by the authoritative pulled row on ack.

---

## 3. Sync metadata

### 3.1 Server columns — every synced table

| Column | Type | Purpose |
|---|---|---|
| `id` | `uuid` (UUIDv7, client-generated; ADR-3) | Stable offline identity |
| `institute_id` | `uuid` | Tenancy + RLS (ADR-2) |
| `version` | `int` (ADR-6) | Per-row edit counter; fast-path optimistic check target |
| `row_version` | `bigint` | **Pull cursor.** Per-institute monotonic, from `institute_sync_counters` |
| `hlc` | `text` `<unixMillis13>:<counter4hex>:<deviceCode>` | Last-write HLC |
| `field_hlc` | `jsonb` (category **M** tables only) | Per-field HLC map for field-level LWW |
| `deleted_at` | `timestamptz` | Tombstone; soft delete ships through pull like any change |

`row_version` assignment: each mutating transaction executes `UPDATE institute_sync_counters SET last_version = last_version + $n WHERE institute_id = $1 RETURNING last_version` and assigns the range to the `n` rows it touched. The row lock serializes writers per institute, so cursors are commit-ordered and gap-free — no CDC, no advisory-lock hashing. Online Server Actions and sync appliers funnel through the same services layer, so *every* write bumps `row_version`. Index `idx_<table>_institute_id_row_version` on every synced table. Per-tenant write serialization is trivially fine at academy scale; the 50,000-student escape hatch is per-table-group counter sharding — an in-protocol evolution.

### 3.2 Server sync tables

```
sync_devices(id uuid PK, institute_id, user_id, device_code text /*4-char base32, UNIQUE per institute*/,
             last_mutation_id bigint, client_schema_version int, client_build text,
             last_seen_at timestamptz, revoked_at timestamptz NULL)
sync_mutations(device_id, mutation_id bigint, UNIQUE(device_id, mutation_id),
               type text, op_schema int, args jsonb, hlc text,
               status text /*applied|skipped|held|rejected*/, result jsonb, applied_at)   -- forensic ledger + idempotency
sync_conflicts(id, institute_id, table_name, entity_id, field text NULL,
               losing_value jsonb, losing_hlc, winning_hlc, losing_mutation uuid, resolved_at NULL)
sync_dead_letters(id, institute_id, device_id, mutation jsonb, error_code, created_at)
sync_scope_versions(user_id PK, scope_version int)        -- bumped on role/assignment change
institute_sync_counters(institute_id PK, last_version bigint, epoch int)
number_sequences(institute_id, kind, prefix, next_value)  -- ADR-3; receipt/admission/voucher numbers
```

### 3.3 Client-only Dexie tables

```
outbox        '++mutationId, status'          // {mutationId, type, opSchema, args, hlc, entityIds[], status: pending|inflight|dead, attempts, error}
outbox_dead   'mutationId'
sync_state    'key'                            // singleton: cursor, epoch, scopeVersion, deviceId, deviceCode, schemaVersion, lastServerAck, hlcState, localReceiptSeq
session_cache 'key'                            // userId, role, permission snapshot, offlineGraceUntil, wrapped data key
```

`outbox.mutationId` is a **gap-free per-device monotonic counter** (Dexie auto-increment) — the push ordering and idempotency key.

---

## 4. Entity-category table

| Cat | Mechanism | Entities (Postgres tables) | Offline writes | Conflict rule |
|---|---|---|---|---|
| **F** — Financial events | Append-only semantic mutations; compensating events only (`fees.voidPayment`), never edit/delete | `fee_payments`, `payment_voids`, `expense_vouchers` | Receptionist/Admin | None by construction; duplicates → **held** (§6); idempotency kills retries |
| **M** — Mutable master | Generic `master.update` mutation (whitelisted table+field map) carrying `changedFields`, `baseVersion`, HLC | `students`, `guardians`, `enrollments`, `teachers`, `teacher_assignments`, `classes`, `sections`, `batches`, `subjects` | Per ADR-5 matrix | **Field-level LWW** via `field_hlc`; losers archived to `sync_conflicts` |
| **S** — Singleton natural-key merge | Dedicated mutations (`attendance.markSheet`, `marks.enterMarks`) | `attendance_sheets`+`attendance_entries` (student **and** teacher), `mark_entries` | Teacher (own scope), Receptionist (student attendance), Admin | Upsert on natural key; **union of exceptions/cells**; per-entry HLC LWW |
| **R** — Reference, pull-only | Pull replication only; edited online via Server Actions | `fee_structures` (effective-dated rows, C §4b), `fee_invoices` (server-generated), `institute_settings`, `announcements`, teacher salary slips (own) | None | Server-authoritative |
| **O** — Online-only | Never in the local DB | question bank, papers/AI generation, reports, `audit_logs`, notification/SMS logs, file uploads, platform module | — | — |

---

## 5. Push/pull protocol

Four **Route Handlers** under `src/app/api/v1/sync/` — dynamic by default in Next 16.2, no `'use cache'` anywhere near them, all POST. JWT in `Authorization` header (no cookies → service-worker-friendly); session + permissions re-verified in the DAL inside each handler (`proxy.ts` does optimistic redirects only). `@upstash/ratelimit` sliding window per device, plus an Upstash lock serializing concurrent pushes per device. Post-ack side effects (payment SMS, notification fan-out) run via `after()`. Vercel's 4.5 MB body limit bounds batches (`experimental.serverActions.bodySizeLimit` does not apply to Route Handlers).

| Endpoint | Purpose |
|---|---|
| `POST /api/v1/sync/register-device` | Issue `deviceId` + `deviceCode`; body `{ platform, clientBuild }` |
| `POST /api/v1/sync/push` | Apply ordered mutations |
| `POST /api/v1/sync/pull` | Row deltas since cursor |
| `POST /api/v1/sync/bootstrap` | Chunked per-table snapshot: `{ table, page }` → rows + `startCursor` (first login, epoch bump, scope reset) |

**Push request / response:**

```jsonc
// request
{ "deviceId": "…", "schemaVersion": 7, "clientBuild": "2026.07.20-3",
  "mutations": [
    { "mutationId": 4102, "type": "fees.recordPayment", "opSchema": 2,
      "hlc": "1753500000123:0002:K7QX",
      "args": { "paymentId": "uuidv7", "studentId": "…", "invoiceId": "…",
                "amountPaisa": 350000, "method": "cash",
                "provisionalReceiptNo": "PRV-K7QX-000123", "collectedAt": "…" } } ] }
// response
{ "lastMutationId": 4102, "minSchemaVersion": 6, "minClientBuild": "2026.07.01-1",
  "results": [
    { "mutationId": 4102, "status": "applied",
      "effects": { "receiptNo": "RCP-2026-000891", "rowVersions": [184301] } }
    // | { "status": "skipped" }                                   // already applied — stored result returned verbatim
    // | { "status": "held", "reason": "FEE_POSSIBLE_DUPLICATE" }  // §6
    // | { "status": "rejected", "error": { "code": "PERM_FORBIDDEN" } }
  ] }
```

**Push semantics (binding):**
- Strict per-device FIFO: server applies in `mutationId` order; `id ≤ last_mutation_id` → `skipped` with the stored result (a retried payment returns the **same** receipt number); a gap → `409 SYNC_SEQUENCE_GAP { expected }` and the client resends from `expected`. Idempotency key = `(deviceId, mutationId)`; `args.paymentId`/`event`-level UUIDs are secondary uniqueness guards.
- Each mutation is its **own transaction**: insert `sync_mutations` → dispatch to a named rebase handler in `src/server/services/sync/handlers/` that re-runs authz + business rules against current state (never a blind row write) → bump `institute_sync_counters` → write `audit_logs` (`source: 'sync'`). Money handlers run `SERIALIZABLE`; others `READ COMMITTED`.
- Deterministic rejection (validation, authz) **advances the watermark** (queue never wedges) and dead-letters client- and server-side; later queued mutations referencing the dead mutation's `entityIds` park with it (C §7). Transient failures (5xx, deadlock) do not advance and retry with exponential backoff + jitter, capped at 24 h.
- Batch caps: ≤ 200 mutations or 800 KB. Stale `opSchema` → up-converters (§8); unconvertible → server dead-letter + `rejected: SYNC_SUPERSEDED` (payload preserved for operator replay).

**Pull request / response:**

```jsonc
// request
{ "deviceId": "…", "schemaVersion": 7, "cursor": "184223", "scopeVersion": 12, "epoch": 3 }
// response
{ "cursor": "184307", "hasMore": false, "scopeVersion": 12, "epoch": 3,
  "resetBuckets": [], "lastMutationId": 4102,
  "changes": { "students": [ /* full row images incl. tombstones */ ], "fee_payments": [ … ] } }
```

- Cursor = last `row_version` seen; per bucket: `WHERE institute_id = $1 AND row_version > $cursor AND <bucket predicate> ORDER BY row_version LIMIT 1000`, paged via `hasMore`.
- Client applies a page **and persists the cursor in one Dexie transaction** — crash-safe resumption. `lastMutationId` prunes the outbox (entries ≤ ack deleted).
- **Scopes are computed server-side from the session — never from client input:**

| Role | Buckets |
|---|---|
| All roles | institute settings, classes/sections/batches, subjects, fee structures, announcements targeted at them |
| Receptionist | all students + guardians + invoices + payments + expense vouchers of the institute; student `attendance_sheets` + `attendance_entries` (bounded — exception-based, so the payload stays small); no marks, no salaries |
| Teacher | students/attendance/tests/marks **only for assigned (class, section, batch) groups**; own profile + salary slips; no fee/expense tables |
| Admin | everything in the institute |

- Client `scopeVersion` < server's → `resetBuckets` lists tables to drop + re-bootstrap. Client `epoch` < server's (tombstone compaction ≥ 90 days, destructive maintenance) → full re-bootstrap.
- **Sync loop:** push-then-pull on `online` event, visibility change, 5 s-debounced after any local write, a 60 s timer while online, and Background Sync registration where supported. A Web Locks mutex ensures one sync runner per origin across tabs.

```mermaid
sequenceDiagram
  participant UI
  participant DX as Dexie (outbox + mirror)
  participant P as POST /api/v1/sync/push
  participant PG as Supabase Postgres
  participant L as POST /api/v1/sync/pull
  UI->>DX: write mutation + optimistic row (_pending) in one tx
  DX->>P: mutations 4101..4108 (deviceId, FIFO, opSchema)
  P->>PG: per mutation: dedupe (deviceId,mutationId) → rebase handler → counter += n → audit log
  P-->>DX: results (receiptNo RCP-2026-000891, held/rejected), lastMutationId=4108
  DX->>L: cursor=184223, scopeVersion=12, epoch=3
  L->>PG: per bucket WHERE row_version > 184223 LIMIT 1000
  L-->>DX: changes incl. own writes in canonical form, cursor=184307
  DX->>DX: upsert rows + cursor (one tx), drop _pending, prune outbox ≤ 4108
  DX->>UI: liveQuery re-renders; provisional receipt shows official number
```

---

## 6. Conflict rules, receipt numbering, double payment

**(F) Financial — no conflicts by construction.** Payments and expense vouchers are immutable facts; corrections are compensating `fees.voidPayment` events (admin `fees:approve` only, per ADR-5/6). Two receptionists taking cash from the same guardian offline is not a merge problem — both cash amounts exist; both events survive.

**Double-payment policy (exact, layered):**
1. **Same device:** the optimistic projection marks the invoice settled instantly; the UI blocks a second collection.
2. **Retries:** `(deviceId, mutationId)` dedupe returns the stored result — never a second charge, always the same receipt number.
3. **Cross-device offline duplicates** (physically unpreventable): the rebase handler, inside its serializable transaction, finds an existing confirmed payment for the same `(student_id, invoice_id | fee period)` from a different device within 7 days → the payment is persisted with `status = 'held'` (`FEE_POSSIBLE_DUPLICATE`), **no receipt number consumed, no invoice allocation**, and an admin resolution task is raised: *confirm* (number allocated at confirmation, advance credit applied) or *refund/void* (never numbered — no gap). Genuine over-payment on a single non-duplicate payment allocates normally with surplus to advance credit (a requirement, not a conflict).

**Receipt numbering (exact; this section fulfils ADR-3's delegation):**
1. `register-device` issues a 4-char base32 `deviceCode` (e.g. `K7QX`).
2. Offline receipt number: **`PRV-{deviceCode}-{zeroPad(localSeq,6)}`** from `sync_state.localReceiptSeq`. The printed slip shows this number, a QR of the payment UUID, and the footer *"Provisional receipt — official number issues on sync."*
3. At apply, the handler allocates the official number from `number_sequences (kind='receipt')` via `UPDATE … RETURNING` inside the payment transaction — **gapless per institute, ordered by server apply time**. Both numbers persist (`receipt_no`, `provisional_receipt_no`); reprints and the ledger show the official number with the provisional as a searchable alias. The push ack's `effects.receiptNo` updates the device immediately.
4. **Rejected:** pre-allocated per-device ranges — dead devices leave permanent gaps (auditors in this market expect contiguous books), ranges exhaust mid-day, and interleaving destroys chronology anyway. All three proposals independently rejected this; ratified.

**(M) Mutable master — field-level LWW.** `master.update` carries `changedFields`, `baseVersion`, HLC. `baseVersion == version` → fast-path apply. Else compare HLC per changed field against `field_hlc[field]`: newer wins, older is dropped *per field* — disjoint edits (A fixes phone, B fixes address) always both survive. Every losing value is archived to `sync_conflicts` and surfaced in an admin review screen — visible, recoverable, never blocking. Server caps the HLC physical component at `serverNow + 5 min` at apply so a future-skewed device clock cannot dominate; past-dated components are legitimate offline captures and are preserved as-is (that is the whole point of HLC LWW), bounded by the > 24 h `SYNC_CLOCK_SKEW` rejection (§9). Fee-structure amounts are exempt: effective-dated rows, edited online only (an LWW overwrite would silently reprice issued invoices).

**(S) Attendance — singleton per class-section-batch-day.** DB constraints: `uq_attendance_sheets_institute_id_class_id_section_id_batch_id_date`; `uq_attendance_entries_sheet_id_student_id`. Exception-based: only deviations from *present* are stored. `attendance.markSheet` upserts the sheet on the natural key (two offline markers converge to one sheet; `effects` returns the canonical `sheet_id`) and merges entries: **union of exception sets; per-student HLC LWW on overlap**, loser to `sync_conflicts`. Reverting to present writes an explicit `status='present'` override entry (never a delete) so corrections propagate and win. Teacher attendance: identical mechanism keyed `(institute_id, teacher_id, date)`. Marks: identical per-cell merge keyed `(test_session_id, student_id, subject_id)`.

---

## 7. Offline auth policy

- Auth.js (NextAuth v5): 15-min access JWT + rotating refresh token, 30-day absolute lifetime — ≥ 2× the **14-day offline-work window**.
- On each successful refresh the client stores a `session_cache` snapshot (userId, role, permission catalog version, scope descriptor, `offlineGraceUntil = now + 14d`). Offline, route guards and outbox enqueue honor the snapshot; access-token expiry offline is irrelevant (no server calls occur).
- **Past `offlineGraceUntil` (G3):** *capture-only mode* — `fees.recordPayment` and `attendance.markSheet` may still enqueue (never lose cash over a token) behind a persistent re-login banner; all other writes and pushes are blocked until re-auth. Safe because **every mutation is re-authorized server-side at replay against the user's *current* permissions** — revoked rights produce per-mutation `PERM_FORBIDDEN` dead letters, with reasons visible.
- Outbox is namespaced by `userId`; a different user on a shared device gets a fresh namespace and cannot read or flush the prior queue. An admin can adopt a stranded queue explicitly (server re-authorizes against the *pusher*, records `on_behalf_of` in `audit_logs`).
- **At-rest protection (honest limits):** sensitive columns (CNIC/B-Form, guardian phones, salaries) are AES-GCM-encrypted in Dexie; the data key is wrapped by a PBKDF2 (310k iterations) key from a 6-digit app PIN, held in memory after unlock; PIN re-lock after 12 h idle. This deters shared-device snooping, not forensics — real mitigations are the role-scoped minimal mirror, the 14-day window, and remote revocation: `sync_devices.revoked_at` → next contact returns `401 SYNC_DEVICE_REVOKED` → client purges IndexedDB.

---

## 8. Service worker, app updates, migrations, version gate

- **Serwist core (`serwist`), compiled from `src/offline/sw.ts` by esbuild in CI** (Turbopack is the Next 16 default; do not depend on the `@serwist/next` webpack plugin). Precache app shell; CacheFirst for hashed assets; offline-fallback document for navigations; **`/api/v1/sync/*` is network-only and bypasses the SW entirely** — a stale SW can never mangle sync.
- **Update flow:** new SW installs and *waits*. "Update ready" toast → on accept: flush outbox if online → `SKIP_WAITING` → reload. Never auto-activate mid-queue.
- **Local migrations:** Dexie `version(n).upgrade()` runs at boot **before** the sync loop. Mirror tables may drop-and-re-bootstrap (cheap; server is authoritative). **The outbox is never rewritten client-side (G2)** — queued mutations keep their capture-time `opSchema`; the server owns interpretation.
- **Server version gate:** every request carries `schemaVersion` + `clientBuild`; below `MIN_CLIENT_SCHEMA` → `426 SYNC_UPGRADE_REQUIRED { minSchemaVersion }`: the client freezes *new* writes (outbox intact), forces the SW update cycle, migrates Dexie, then pushes.
- **Deploy discipline (binding):** expand/contract schema changes; server keeps up-converters (`src/server/services/sync/upconvert/fees.recordPayment.v1to2.ts`) for the **last two `opSchema` generations, retained ≥ 30 days**; `MIN_CLIENT_SCHEMA` may be raised only after ≥ 14 days (the offline window) *and* fleet confirmation via `sync_devices.last_seen_at`/`client_schema_version`. Older payloads go to `sync_dead_letters` (`SYNC_SUPERSEDED`, full payload preserved) with an admin replay screen — quarantined with an owner, never silently dropped.

---

## 9. Failure modes

| Failure | Handling |
|---|---|
| Interrupted push | Blind resend is safe: `(deviceId, mutationId)` dedupe returns stored results (same receipt numbers); watermark resumes from `409 { expected }` |
| Interrupted pull | Page + cursor committed in one Dexie tx; resume from cursor; pulls are idempotent upserts by `id` |
| Clock skew | Ordering never uses wall clocks (device sequence / `row_version` / server apply time); HLC clamps to `max(physical, lastHlc+1)`, server caps physical at `serverNow + 5 min` at apply (future skew only — past-dated HLCs are legitimate offline captures); > 24 h drift → `SYNC_CLOCK_SKEW` "fix device clock"; financial dates use server clock |
| Device loss/theft | Unsynced work is lost and *visible*: persistent "N unsynced · last synced Xh ago" badge escalating to red; Admin device dashboard (`last_seen_at` staleness); provisional slips reconcilable by QR/UUID and voidable by Admin; `revoked_at` remote wipe |
| Storage eviction | `navigator.storage.persist()` at install; `storage.estimate()` warning at 80%; missing `sync_state` sentinel at boot → clean re-registration + bootstrap; aggressive sync keeps the at-risk outbox window short |
| Poison mutation | Deterministic reject → advance watermark, dead-letter with full payload + reason, park dependents by `entityIds`; transient → backoff retry; server replay bug → fix, then re-replay held/dead ops from `sync_mutations` by id (B's escape hatch) |
| Concurrent tabs | Dexie is cross-tab; Web Locks mutex → single sync runner |

---

## 10. Online-only features (explicit)

Reports & exports (PDF/Excel/CSV); question bank, paper generation (manual/random/**AI**) and printing workflows; announcement creation/scheduling and all SMS/push dispatch; file/document/photo uploads; fee-structure and grading-system edits; payment voids and all `approve` actions (ADR-5 `A` column); user/device/role management and device revocation; salary processing; dashboard financial aggregates (widgets degrade to local-mirror figures with a "as of last sync" badge); super-admin platform module; audit-log browsing. Everything else — admissions, profile edits, attendance (student + teacher), fee collection + provisional receipt printing, expense voucher entry, marks entry, student search/ledger, class registers — works fully offline.
