# Sync Proposal B — Operation/Event-Log Sync (Command Outbox + Server Replay)

**Champion claim:** in this domain the conflicts are *business* conflicts (double fee collection, twice-marked attendance, receipt sequencing), not row conflicts. Therefore the unit of sync is the **domain command**, not the row diff. Clients queue commands (`RecordPayment`, `MarkAttendance`, `UpdateStudent`, …) in a local outbox; the server replays them through the same domain services the online path uses, with per-command idempotency and merge rules; clients then pull **materialized state deltas** keyed by a server-side row sequence. The client never writes authoritative state — it writes *intent* plus an optimistic local projection.

---

## 1. Client-side storage

**Choice: IndexedDB via `dexie` v4 (+ `dexie-react-hooks`).** Rejected: SQLite-wasm over OPFS (wa-sqlite / official sqlite3 wasm).

| Criterion | Dexie/IndexedDB | SQLite-wasm/OPFS |
|---|---|---|
| Payload size | ~30 KB | ~1 MB wasm, cold-start cost on low-end Android (our receptionists) |
| Multi-tab | Native (IDB is cross-tab; Dexie has `on('storagemutated')`) | Needs a SharedWorker/OPFS-SAH lock dance; COOP/COEP headers to get SharedArrayBuffer, which complicates a Vercel-hosted PWA |
| Query power | Index lookups only | Full SQL |
| Fit for op-log | Perfect — outbox is a FIFO table; read models are key-value by id + a few indexes | Overkill |

The op-log approach is exactly what makes SQL power unnecessary client-side: the client holds **read models**, not a relational source of truth. All joins/aggregations that matter offline (student ledger, class register) are served as pre-shaped projections.

**Local schema (Dexie stores) — mirrors Postgres in identity, differs in shape:**

```ts
// src/lib/offline/db.ts — Dexie stores (illustrative index strings)
students:            'id, institute_id, [class_id+section_id+batch_id], status, name_lower'
guardians:           'id, student_id'
fee_invoices:        'id, student_id, [student_id+period], status'
fee_payments:        'id, student_id, invoice_id, receipt_no, provisional_receipt_no'
attendance_sheets:   'natural_key, [class_id+section_id+batch_id+date]'   // natural_key = `${class}:${section}:${batch}:${date}`
attendance_entries:  '[sheet_key+student_id], sheet_key'
fee_structures:      'id, class_id'
expenses:            'id, [category+date]'
_outbox:             '++client_seq, op_id, status, depends_on'
_meta:               'key'          // cursors, device_id, schema_version, session snapshot
_dead_letters:       'op_id'
_conflicts:          '++id, entity_table, entity_id'
```

Differences from Postgres, deliberately: (1) mirrored rows are **denormalized projections** (e.g. `students` embeds guardian phone list; `fee_invoices` carries `outstanding` precomputed) — the server pull endpoint emits these shapes, so client code never re-derives money math; (2) no audit tables, question bank, or reports locally — offline scope is the operational subset (students, fees, attendance, expenses, class/section/batch reference data); (3) every mirrored row carries `row_seq` (server change sequence) and `deleted_at` verbatim.

**Optimistic overlay:** UI reads = mirrored row ⊕ pending outbox ops folded on top by a pure `projectPending()` reducer per entity. When the server ack arrives, the pending op is deleted and the pulled authoritative row replaces the overlay — a natural "rebase" with no merge code on the client.

## 2. Sync metadata

**Per operation (the primary unit):**

| Field | Type | Purpose |
|---|---|---|
| `op_id` | UUIDv7 (`uuid` pkg, `v7()`) | Global idempotency key; generated at enqueue time |
| `client_seq` | bigint, per-device monotonic | FIFO ordering + resumable ack watermark |
| `device_id` | UUID (issued at handshake) | Scoping, receipt prefixes, revocation |
| `op_type` / `op_schema` | text / int | Dispatch + versioned up-conversion after deploys |
| `hlc` | `pad(wallMs)-pad(counter)-deviceId` string | Hybrid Logical Clock; lexicographically sortable; used only for LWW tie-breaks |
| `payload` | JSON (Zod-validated) | Command arguments incl. `base_version` for mutable-data ops |
| `depends_on` | op_id \| null | Causal chain (e.g. `AdmitStudent` → `RecordPayment` for that student) |

**Per mirrored row (server side, on every syncable table):** `row_version int` (bumped on write; optimistic-concurrency check target), `row_seq bigint` (from one global Postgres sequence, set by trigger on insert/update — the pull cursor), `updated_by_op uuid`, `deleted_at timestamptz` (soft delete doubles as tombstone; tombstones ship in pulls and are retained ≥90 days before hard purge, with a "purge watermark" that forces full resync of clients older than it).

**Server sync tables:**

```
sync_devices(id pk, institute_id, user_id, name, last_applied_client_seq,
             app_version, schema_version, revoked_at, last_seen_at)
sync_operations(op_id pk, institute_id, device_id, user_id, client_seq,
                op_type, op_schema, payload jsonb, hlc, status, result jsonb,
                server_seq, applied_at)          -- UNIQUE(device_id, client_seq)
sync_conflicts(id pk, institute_id, entity_table, entity_id, field,
               winning_op_id, losing_op_id, losing_value jsonb, resolved_at)
sync_dead_letters(op_id pk, institute_id, device_id, payload, error, created_at)
receipt_counters(institute_id pk, next_number bigint)
```

`sync_operations` is also the **audit log** the requirements demand — one design pays for two features.

## 3. Push/pull protocol (Next.js 16.2 Route Handlers)

All endpoints are Route Handlers (dynamic by default, which is what we want; no `'use cache'` anywhere near sync). Session is verified in the DAL inside each handler — `proxy.ts` only does optimistic redirects, per the auth guide.

| Endpoint | File | Purpose |
|---|---|---|
| `POST /api/sync/handshake` | `src/app/api/sync/handshake/route.ts` | Register/refresh device; returns `device_id`, role-scope descriptor, `min_supported_client_version`, purge watermark |
| `POST /api/sync/push` | `src/app/api/sync/push/route.ts` | Batch of ops, ≤50/req, ≤1 MB |
| `POST /api/sync/pull` | `src/app/api/sync/pull/route.ts` | Cursor-based delta pull (POST so the cursor map travels in the body) |
| `POST /api/sync/bootstrap` | `src/app/api/sync/bootstrap/route.ts` | Chunked initial snapshot per table for a fresh device |

**Push request/response:**

```jsonc
// request
{ "device_id": "…", "app_version": "1.8.0",
  "ops": [ { "op_id": "…", "client_seq": 41, "op_type": "RecordPayment",
             "op_schema": 2, "hlc": "…", "depends_on": null, "payload": { … } } ] }
// response (per-op, same order)
{ "results": [ { "op_id": "…", "status": "applied",
                 "mappings": { "provisional_receipt_no": "OFF-K3F2-0007", "receipt_no": "R-2026-014312" } },
               { "op_id": "…", "status": "duplicate" },
               { "op_id": "…", "status": "held", "reason": "possible_double_payment" },
               { "op_id": "…", "status": "rejected", "error": { "code": "STUDENT_INACTIVE" } } ],
  "acked_through_client_seq": 42 }
```

**Guarantees:** ops are applied **in `client_seq` order per device**, each in its own Postgres transaction (`SERIALIZABLE` for money ops, `READ COMMITTED` elsewhere). Idempotency = insert into `sync_operations` first; unique `op_id` violation ⇒ return the stored prior `result` (so retries after a lost response return the *same* receipt mapping). Cross-device ordering is **not** guaranteed and doesn't need to be — commutativity comes from the merge rules in §4, and `depends_on` handles intra-device causality. The server rejects a batch whose `client_seq` opens a gap vs `last_applied_client_seq` (client re-syncs its ack watermark from the handshake).

**Pull:** the client sends `{ cursor: "184532", tables?: [...] }`; the server returns rows from all in-scope tables with `row_seq > cursor`, ordered by `row_seq`, capped at 500 rows, plus `{ next_cursor, has_more }`. The client persists a whole batch + the cursor in **one Dexie transaction**, so an interrupted pull resumes exactly. Because ops mutate rows and rows carry `row_seq`, push acks are automatically reflected in the next pull — no separate "changes feed" infrastructure, no Postgres logical replication, no extra managed service.

**Partial sync scoping** is computed **server-side from the session**, never trusted from the client:

| Role | Scope predicate applied to every pull/bootstrap query |
|---|---|
| Teacher | Rows where (class, section, batch) ∈ their assignments; students of those groups; attendance sheets they own; their test sessions. No fee or expense tables. |
| Receptionist | Whole institute: students, guardians, fee_* , attendance, reference data. Expenses read-only unless permitted. |
| Admin | Whole institute. |

Scope changes (teacher reassigned) bump a `scope_version` in the handshake; a changed `scope_version` triggers targeted re-bootstrap of affected tables and local deletion of now-out-of-scope rows.

```mermaid
sequenceDiagram
  participant UI
  participant Dexie as Dexie (outbox+mirror)
  participant SW as SyncEngine (in-app, Background Sync assisted)
  participant RH as /api/sync/* Route Handlers
  participant PG as Supabase Postgres
  UI->>Dexie: enqueue op (op_id, client_seq, hlc) + optimistic overlay
  SW->>RH: POST /push (batch, FIFO)
  RH->>PG: insert sync_operations → replay via domain service → bump row_seq
  RH-->>SW: per-op results + receipt mappings
  SW->>RH: POST /pull (cursor)
  RH-->>SW: scoped rows where row_seq > cursor
  SW->>Dexie: apply batch + cursor atomically, drop acked ops
```

## 4. Conflict detection & resolution — per entity category

**(a) Append-only financial events (fee payments, expenses).** Never merged, never LWW — money is append-only facts. Detection is at two levels. *Technical:* `op_id` uniqueness kills retries/dupes from the same device. *Business (the double-payment guard):* the `RecordPayment` handler, inside its serializable transaction, checks for an existing **confirmed** payment for the same `(student_id, invoice_id | fee_period)` from a *different* op within a 7-day window. If found, the payment is still persisted (cash physically changed hands — silently dropping it would corrupt the till) but with `status = 'needs_review'`, no receipt number consumed, invoice allocation withheld, and an admin task raised: resolve as *advance credit* toward next month or *refund*. Invoice allocation (which months a payment settles, late-fee application) is computed **server-side at replay**, so two offline receptionists can never both "close" the same invoice — the second allocation simply lands on the next outstanding period or becomes credit. Expenses: pure append with dedupe on `op_id` only.

**(b) Mutable master data (student profile, teacher profile, fee structure edits).** `UpdateStudent` payload = `{ student_id, base_version, changed_fields: {…} }` — a **field-level patch, never a whole row**. Replay: if `base_version == row_version`, apply. If stale, apply **per-field**: fields untouched since `base_version` apply cleanly (patches to disjoint fields always merge); same-field collisions resolve by **HLC last-writer-wins**, and the losing value is written to `sync_conflicts` for admin review — nothing is silently lost, satisfying the audit requirement. HLC (not wall clock) makes LWW immune to modest clock skew; §7 handles gross skew.

**(c) Singleton-per-day attendance.** The invariant "exactly ONE record set per class-section(-batch) per day" is enforced as a natural key, and the command is designed to be commutative. `MarkAttendance` payload = `{ class_id, section_id, batch_id, date, exceptions: [{student_id, status, hlc}] }` — only deviations from present, matching the exception-based UX. Replay **upserts** the sheet on the natural key `(institute_id, class_id, section_id, batch_id, date)` (unique index) and merges entries: the exception sets **union**; where two markers set different statuses for the same student, per-student **HLC-LWW** with the loser logged to `sync_conflicts`. An `UnmarkAttendance(student_id)` exception (revert to present) is an explicit tombstone-style entry so that "marked absent then corrected" beats an older "absent" from another device. Result: attendance marked twice offline converges to one sheet, no duplicates, deterministic order-independence.

**(d) Sequential receipt numbers.** **Policy: device-prefixed provisional numbers, reconciled to a gapless server sequence at apply time.** Offline, the client prints `OFF-{4-char device code}-{per-device counter}` clearly labelled *Provisional Receipt* (with QR of `op_id`). At replay, `RecordPayment` takes `SELECT … FOR UPDATE` on the institute's `receipt_counters` row and assigns the final `R-{year}-{n}` — strictly gapless in *issue order at the server*, which is the defensible ordering for a paper trail. The mapping is returned in the push ack and pulled into the mirror; the UI offers "reprint final receipt," and the student ledger shows both numbers. **Rejected:** pre-allocated per-device ranges (R-1000–1999 to device A) — devices lose ranges (gaps in a financial sequence invite auditor questions in the Pakistan context), range exhaustion mid-day is a hard failure, and interleaved ranges destroy chronological ordering anyway. Held (`needs_review`) payments consume **no** number until confirmed, so voided duplicates never create gaps.

## 5. Auth while offline

- Auth.js (NextAuth v5) JWT strategy: **access token 15 min, rotating refresh token 30 days**, refresh handled by the sync engine opportunistically whenever online.
- **Offline-work window: 14 days.** At each successful auth, the client stores a signed **session snapshot** (user id, role, permission set, scope descriptor, `offline_until = now + 14d`) in `_meta`. Local route guards and the outbox enqueue path honor it. Past `offline_until` with no connectivity: app drops to **read-only** (mirror browsable, no new ops) and shows a re-login wall. The outbox is *retained* through logout/re-login of the **same user** and pushed after re-auth.
- Refresh token expiring while offline is therefore non-fatal by design: authorization of queued ops happens **server-side at replay** against the user's *current* permissions — a user whose rights were revoked while offline gets `rejected: FORBIDDEN` per op, and those land in the local dead-letter surface with an explanation. The client never needs a live token to keep queueing (until the 14-day window), only to push.
- **Local data protection:** IndexedDB is plaintext, so we encrypt sensitive columns (CNIC/B-Form, guardian phones, salary figures) with WebCrypto AES-GCM. The data key is wrapped by a key returned at login and cached in IndexedDB — honest assessment: this is **obfuscation against casual access**, not protection against a determined attacker with device control; real mitigations are the 14-day window, minimal offline scope per role, and **remote device revocation**: admin sets `sync_devices.revoked_at`; the next handshake/push returns `410 DEVICE_REVOKED` and the client wipes all local stores.

## 6. PWA updates

- **Serwist (core `serwist` runtime), hand-rolled build**: `src/sw.ts` compiled with `esbuild` in CI (the `@serwist/next` webpack plugin is avoided since Turbopack is the Next 16 default). SW precaches the app shell; **all `/api/sync/*` traffic bypasses the SW entirely** (network-only) so a stale SW can never mangle sync.
- **Update flow:** SW installs in background; the app shows "Update ready" and calls `skipWaiting` **only when the outbox is empty or immediately after a successful push** — never mid-queue. `clients.claim()` on activate; hard reload after.
- **Local schema migrations:** Dexie versioned migrations (`db.version(n).stores(...).upgrade(...)`) run at boot **before** the sync engine starts. Mirror-only migrations may simply drop-and-re-bootstrap tables (cheap, authoritative data is server-side); **outbox migrations are sacred** — an upgrade function must up-convert queued ops or leave them and rely on server-side up-conversion.
- **Server version gate:** every sync request carries `app_version` + `op_schema` capabilities; handshake returns `min_supported_client_version`. Below it ⇒ `426 Upgrade Required`: the client **blocks new writes**, forces the SW update cycle, *then* pushes the queue.
- **Stale queued writes after a breaking deploy:** this is where op-log shines. Commands are stable *intents*, so the server keeps **up-converters for the last two `op_schema` versions per op type** (`upconvert/RecordPayment.v1to2.ts`); an old-shape `RecordPayment` still replays correctly through today's domain logic. Truly unconvertible ops go to `sync_dead_letters` with an admin resolution screen — never silently dropped, never blocking the rest of the queue.

## 7. Failure modes & recovery

| Failure | Handling |
|---|---|
| Interrupted push | Per-op idempotency + `acked_through_client_seq` watermark; client resends from watermark; duplicate `op_id` returns the stored original result (incl. the same receipt number) |
| Interrupted pull | Batch + cursor persisted in one Dexie transaction; resume from cursor; pulls are idempotent upserts by `id` |
| Clock skew | HLC absorbs normal skew (logical counter dominates); server rejects ops whose HLC wall component is > 24 h ahead of server time (`rejected: CLOCK_SKEW`, client shows "fix device clock" and re-stamps); all authoritative timestamps (`applied_at`, receipt date) are server clock |
| Device loss/theft | Remote revocation wipes on next contact; 14-day auth window + field encryption bound the exposure; unsynced ops on a lost device are physically unrecoverable — mitigated by aggressive auto-push (every 30 s online + Background Sync API retry) and a persistent "N unsynced" badge so staff know to sync before pocketing a device |
| Storage eviction | `navigator.storage.persist()` requested at install (granted for installed PWAs on Chromium); a sentinel in `_meta` detects wipe → forced re-handshake + bootstrap; evicted outbox = lost intents, same mitigation as device loss (small windows, visible badge) |
| Poison outbox message | Per-op `attempts` counter; permanent server rejection or 5 transport failures ⇒ move to `_dead_letters` (mirrored to `sync_dead_letters`), **skip it, continue the queue** — except ops chained via `depends_on`, which dead-letter together to preserve causality; surfaced in an admin "Sync issues" screen |
| Server-side replay bug | Ops are retained in `sync_operations`; after a fix, `held`/dead-lettered ops can be re-replayed by op_id — an escape hatch row-sync approaches simply don't have |

## 8. Why this approach wins — and honest weaknesses

**Wins.** (1) Conflict rules live where they belong: `RecordPayment` *knows* what a double payment means; no generic row-merge can express "keep the money, hold the receipt, raise a review task." (2) The op log **is** the required audit log, and replay-ability gives disaster recovery and bug-fix re-processing for free. (3) Commands-as-intents tolerate schema evolution (up-converters) far better than row diffs, directly answering the update-friendliness requirement. (4) Server stays boring: plain Postgres + triggers for `row_seq`, plain Route Handlers, no logical replication, no extra managed service; Upstash Redis is only used to rate-limit sync endpoints and lock per-device push concurrency. (5) Payloads are small and human-debuggable JSON.

**Honest weaknesses.** (1) **Per-command server cost:** every new offline-capable feature needs a command handler with explicit idempotency/merge semantics — there is no generic "sync this table" lever; discipline required as the team grows. (2) **Optimistic divergence:** the client's projection can differ from the server's replay outcome (held payment, LWW loss); the UX must handle "your entry was adjusted" gracefully, which is real design and QA work. (3) **Pull projections are bespoke:** denormalized read models mean the pull layer must be updated when Postgres schema changes — a second place to touch. (4) **Testing burden:** correctness depends on commutativity/idempotency of handlers; we must invest in property-based tests (fast-check) replaying shuffled op interleavings, or convergence is only asserted, not proven. (5) No off-the-shelf ecosystem (vs ElectricSQL/PowerSync/cr-sqlite) — we own every line of the engine; conversely we also own no vendor risk. (6) Cross-device *reads* are only as fresh as the last pull; a receptionist can genuinely take cash for an invoice another device already settled minutes ago offline — the design contains the damage (hold + review) but cannot prevent it; nothing can, offline.
