# Sync Proposal C — Hybrid: Domain Events for Transactions, Row-Versioned LWW for Master Data

**Author stance:** Money and attendance are *facts that happened* — model them as append-only events that can never conflict. Profiles and fee structures are *current state* — model them as row-versioned documents with last-write-wins. One protocol, two payload kinds, zero extra infrastructure: Dexie outbox on the client, two Next.js 16.2 Route Handlers on the server, Supabase Postgres as the single source of truth.

---

## 1. Client-side storage: Dexie 4 on IndexedDB

**Chosen:** `dexie` + `dexie-react-hooks` (`useLiveQuery` for reactive UI reads).

**Rejected: SQLite-wasm / OPFS (wa-sqlite, sqlite-wasm).** It needs COOP/COEP headers for SharedArrayBuffer (complicates Vercel headers config), ships ~1 MB of wasm into a PWA whose selling point is fast loads, has weaker Safari/older-Android support (receptionists run cheap hardware), and buys SQL joins we don't need — every offline read here is "students of one class-section-batch" or "invoices of one student": single-index Dexie queries. **Rejected: raw IndexedDB** — Dexie's versioned `db.version(n).stores().upgrade()` migrations are exactly the local-migration primitive §6 requires.

**Local schema ≠ Postgres mirror.** The device holds only its role-scoped slice (§3), and only sync-relevant tables. Normalized server tables that exist purely for reporting (audit tables, notification logs, SMS delivery logs) never sync down.

| Dexie table | Contents | Relation to Postgres |
|---|---|---|
| `students`, `guardians`, `enrollments`, `classes`, `sections`, `batches`, `subjects`, `fee_structures`, `teachers`, `fee_invoices` | Pull-replicated master data | Same UUID PKs and column names as Postgres (Prisma `@@map` snake_case); denormalized read helpers allowed (e.g. `students.classSectionLabel`) |
| `attendance_entries`, `payments`, `marks` | Local projections: server-confirmed rows **plus** optimistic rows projected from unsynced outbox events (`_pending: true`) | Server rows are authoritative; pending rows are replaced on ack |
| `outbox` | Append-only queue of mutations awaiting push: `{mutationId, kind, type, payload, hlc, baseVersion?, entityId, actorUserId, schemaVersion, attempts, status}` | No server equivalent; mirrors into `sync_mutations` on push |
| `outbox_dead` | Parked poison mutations (§7) | — |
| `sync_state` | `{cursor, scopeHash, epoch, lastSyncAt, deviceId, deviceCode, hlcState, localReceiptSeq}` | — |
| `meta` | schema version, wrapped crypto key, logged-in user id | — |

Every replicated row carries `rowVersion` (server-assigned) and `deletedAt` (tombstone) so pulls are pure upserts.

## 2. Sync metadata

**Client clock: Hybrid Logical Clock (HLC).** One HLC per device persisted in `sync_state.hlcState`, encoded sortable: `<physicalMs 13 digits>-<counter 4 hex>-<deviceCode>`. HLCs give per-device causal ordering and a deterministic LWW comparator that survives clock skew (§7). Server wall-clock (`received_at`) remains authoritative for financial reporting dates.

**Server-side, every synced master table gets:**

| Column | Type | Purpose |
|---|---|---|
| `id` | `uuid` (UUIDv7, client-generated for offline creates) | Stable identity, sortable |
| `institute_id` | `uuid` | Tenant scoping + RLS |
| `row_version` | `bigint` | Per-institute monotonic; pull cursor |
| `updated_hlc` | `text` | LWW comparator |
| `updated_by` | `uuid` | Audit |
| `deleted_at` | `timestamptz` | Tombstone (soft delete only; compacted after 90 days with epoch bump forcing re-bootstrap of ancient clients) |

`row_version` is assigned from `institute_sync_counters(institute_id pk, last_version bigint)`: every mutating transaction does `UPDATE … SET last_version = last_version + 1 RETURNING last_version` first. This row lock serializes writers **per institute**, guaranteeing gap-free, strictly-ordered cursors — no `pg_snapshot` gymnastics, no rows missed to out-of-order commits. At academy scale (a handful of concurrent staff per institute) the cost is negligible; the ceiling is discussed in §8. Index `(institute_id, row_version)` on every synced table.

**Event and protocol tables (server):**

```
domain_events(
  event_id uuid PK,            -- client-generated: THE idempotency key
  institute_id uuid, device_id uuid, actor_user_id uuid,
  event_type text,             -- 'payment.recorded' | 'payment.voided' | 'expense.recorded'
                               -- | 'attendance.marked' | 'marks.entered' ...
  entity_id uuid, payload jsonb,
  client_hlc text, schema_version int,
  row_version bigint,          -- same per-institute counter → events pull on the same cursor
  received_at timestamptz, flag text NULL   -- e.g. 'possible_duplicate_collection'
)
sync_mutations(mutation_id uuid PK, device_id, status, result jsonb, received_at)  -- push idempotency ledger
sync_devices(device_id PK, institute_id, user_id, device_code text UNIQUE per institute, last_seen_at, revoked bool)
sync_conflicts(id, institute_id, table_name, entity_id, losing_payload jsonb, losing_hlc, winning_hlc, resolved bool)
sync_dead_letter(id, mutation payload…, reason)                                    -- §6/§7
```

Events are applied to relational projections (`payments`, `attendance_entries`, `marks`) **in the same transaction** that inserts the event row — the event log doubles as the audit log the requirements demand.

## 3. Push/pull protocol — two Route Handlers

Files: `app/api/sync/push/route.ts`, `app/api/sync/pull/route.ts`, `app/api/sync/bootstrap/route.ts`. Route Handlers are dynamic and uncached by default in Next 16.2 — correct for sync; no `'use cache'` anywhere near these. Auth: Auth.js session JWT verified in a DAL call at the top of each handler (per the Next 16 auth guidance, `proxy.ts` does only the optimistic redirect; authorization lives in the handler). Rate limiting: `@upstash/ratelimit` sliding window per device. Post-ack side effects (payment SMS, notification fan-out) run via `after()` so they never delay the sync response.

### `POST /api/sync/push`

```jsonc
// request
{ "deviceId": "…", "deviceCode": "R2", "clientBuild": "2026.07.20-3", "schemaVersion": 7,
  "mutations": [
    { "mutationId": "uuidv7", "kind": "event",  "type": "payment.recorded",
      "hlc": "…", "payload": { /* §4a */ } },
    { "mutationId": "uuidv7", "kind": "upsert", "table": "students",
      "entityId": "…", "baseVersion": 4182, "hlc": "…", "payload": { /* changed fields */ } }
  ] }
// response
{ "results": [
    { "mutationId": "…", "status": "applied",   "server": { "receiptNo": 10412, "rowVersion": 4201 } },
    { "mutationId": "…", "status": "duplicate" },              // replay — safe
    { "mutationId": "…", "status": "conflict",  "resolution": "lww-lost", "serverRow": { … } },
    { "mutationId": "…", "status": "rejected",  "reason": "forbidden|invalid|superseded" } ],
  "minClientBuild": "2026.07.01-1" }
```

- **Batching:** ≤ 200 mutations or 512 KB per request; outbox drains FIFO; the client never sends batch *N+1* before batch *N* is fully acked → **per-device total order**. Cross-device order is server arrival order; §4's rules make that safe.
- **Idempotency:** `mutationId` (and `event_id` for events) unique-inserted into `sync_mutations` first; a replay returns the stored result verbatim. Network death mid-response is therefore harmless — the client just resends.
- **Each mutation is its own transaction** (event insert + projection + counter bump), so one poison mutation can't roll back a whole batch; results are per-mutation.
- Server re-authorizes every mutation against the *pushing* user's permissions **and** checks `actorUserId` matches (admins may push on behalf of a revoked user's stranded queue).

### `GET /api/sync/pull?cursor=4180&limit=500`

Response: `{ changes: { students: [...], fee_invoices: [...], domain_events: [...] }, cursor: 4201, hasMore: false, scopeHash: "a91f…", epoch: 3 }`.

- One query per synced table: `WHERE institute_id = $inst AND row_version > $cursor AND <role predicate> ORDER BY row_version LIMIT …`. Client upserts rows and **persists the new cursor in the same Dexie transaction** — crash-safe checkpointing.
- **Role scoping is computed server-side from the session, never from client input.** Teacher predicate: entities reachable from `teacher_assignments` (their class-section-batch groups, those students, their subjects' marks/attendance) — no fee or expense tables at all. Receptionist: institute-wide students, guardians, fee structures, invoices, payment events; no marks. Admin: everything in the institute.
- **Scope changes** (teacher assigned a new section mid-term): the pull compares the stored `scopeHash` (hash of the user's assignment set) with the current one; on mismatch it returns `reset: ["students","enrollments", …]` and the client re-bootstraps just those tables. This avoids the classic "cursor already passed those rows" hole.
- **`epoch`** bumps on tombstone compaction or destructive server maintenance → full re-bootstrap.
- Trigger policy: pull on app focus, on `online` event, after every push, and every 5 minutes while visible. (Supabase Realtime can later be added purely as a "poke to pull" wake-up — it never carries data.)

### `GET /api/sync/bootstrap?table=students&page=…`
Paginated initial snapshot per role scope, returns the starting cursor. Used on first login, epoch bump, and scope resets.

```mermaid
sequenceDiagram
  participant UI
  participant Dexie as Dexie (outbox+tables)
  participant SW as SyncManager (app/SW)
  participant API as /api/sync/* (Route Handlers)
  participant PG as Supabase Postgres
  UI->>Dexie: write mutation + optimistic projection (one tx)
  SW->>API: POST /push (FIFO batch, mutationIds)
  API->>PG: per-mutation tx: idempotency check → apply → counter++
  API-->>SW: per-mutation results (receiptNo, conflicts)
  SW->>Dexie: replace pending rows, park rejects
  SW->>API: GET /pull?cursor
  API-->>SW: changes + cursor
  SW->>Dexie: upsert rows + cursor (one tx)
```

## 4. Conflict detection & resolution per entity category

### (a) Append-only financial events — payments, expenses
**No conflicts by construction.** Events are immutable facts; two receptionists collecting the same student's fee offline both *actually took cash*, so both events must survive. Corrections are compensating events (`payment.voided` referencing the original `event_id`), never edits or deletes.

Payment payload: `{ studentId, invoiceId | { month, feeType }, amount, method, discountApplied, provisionalReceiptNo, collectedAt }`.

**Double-payment guard (layered):**
1. **Same device:** the optimistic projection marks the invoice paid in Dexie instantly — the UI physically blocks a second collection.
2. **Retries/replays:** `event_id` idempotency — a resent event is a no-op, never a second charge.
3. **Cross-device offline duplicates** (physically unpreventable): the server applies *both*, detects that the invoice was already settled, allocates the surplus to the student's **advance-payment credit** (money is never dropped), stamps the second event `flag = 'possible_duplicate_collection'`, and pushes an in-app + dashboard anomaly for the admin, who resolves via refund or `payment.voided`.

### (b) Mutable master data — student profiles, teachers, fee structures
**Row-versioned LWW with a conflict archive.** Push carries `baseVersion` + `hlc`. If `baseVersion == row_version` → fast-path apply. If not → concurrent edit: compare `updated_hlc`; **higher HLC wins the whole row**; the losing payload is written to `sync_conflicts` and surfaced as an admin notification ("Reception-2's edit to Ali Raza's guardian phone was overridden — review"). Nothing is silently lost, but nobody is blocked. Tombstone vs. edit follows the same HLC rule (and "delete" for students is `status = inactive`, itself just an LWW field). **Exception:** fee-structure *amounts* are never edited in place — they are effective-dated rows (`valid_from`), because an LWW overwrite of a fee amount would silently reprice already-issued invoices.

*Rejected:* field-level merge (needs per-field version vectors — complexity unjustified when the conflict archive covers the rare loss) and “first-writer-wins + manual merge” (blocks receptionists on admin arbitration).

### (c) Singleton-per-day attendance
Natural key + **student-level merge**, exploiting the exception-based UX. Server: `attendance_sheets(class_id, section_id, batch_id, date)` UNIQUE, plus `attendance_entries(sheet_id, student_id, status, hlc)` UNIQUE on `(sheet_id, student_id)`. The `attendance.marked` event carries the full exception list `{sheetKey, exceptions: [{studentId, status}], hlc}` (absent students only — everyone else defaults present). Application rule: upsert the sheet (first event creates it; “exactly one record set per class-section-day” is a DB constraint, not a hope), then per student: insert entry, or overwrite iff incoming `hlc >` stored `hlc`. Two markers offline → the union of their exception sets, with per-student LWW on overlap. A re-mark that clears an absence sends an explicit `{studentId, status: 'present'}` exception so the merge stays monotone. Teacher attendance follows the identical mechanism.

### (d) Sequential receipt numbers
**Policy: device-prefixed provisional numbers, reconciled to a gapless per-institute server sequence.**

- Offline, the client issues `PRV-{deviceCode}-{localSeq}` (e.g. `PRV-R2-0117`) from `sync_state.localReceiptSeq`; the printed offline receipt shows this number with a "provisional — official number issues on sync" footer (a normal, accepted practice for Pakistani academy audits).
- On event application the server assigns `receipt_no` from `institute_receipt_counters(institute_id, last_no)` — a counter row bumped inside the payment transaction, **not** a Postgres `SEQUENCE` (sequences leak gaps on rollback; audits hate gaps). Assignment order = server arrival order.
- The push ack returns `{receiptNo}`; the client updates the local payment row; any reprint shows the official number with the provisional retained as a searchable alias (`payments.provisional_receipt_no`).

*Rejected:* pre-allocated per-device number ranges — they create permanent gaps and wildly non-chronological sequences (device R3's block issued weeks late), which is worse for audit than a clearly-labeled provisional scheme, and range exhaustion mid-offline-day is an unrecoverable UX dead end.

## 5. Auth while offline

- **Tokens:** Auth.js JWT session cookie, 15-min access claims with rolling refresh while online; refresh token 30 days. The **offline work window is 14 days**, enforced client-side from an `offlineGraceUntil` claim minted at last successful refresh.
- **Offline operation never calls the server.** Reads/writes hit Dexie under the cached session identity. A local **6-digit PIN unlock** (PBKDF2-derived) gates the app after 12 h idle, since cookie expiry can't be enforced offline.
- **Grace expiry offline:** the app drops to *capture-only mode* — writes still queue to the outbox (never lose a fee collection over a token), but a banner demands online re-login before anything pushes.
- **Refresh token expired/revoked at reconnect:** `/api/sync/push` returns 401; the outbox is preserved; after re-login the queue drains — only if the logged-in `userId` matches the outbox namespace (`meta.userId`). A different user on the shared device gets a fresh namespace and cannot read or flush the previous queue; an admin can adopt a stranded queue explicitly (server re-authorizes via `actorUserId`, §3).
- **Local data protection:** IndexedDB is plaintext at rest, so sensitive columns (CNIC/B-Form, guardian phones, salaries) are AES-GCM encrypted via WebCrypto, key wrapped by the PIN-derived key as a non-extractable `CryptoKey`. Honest limit: this defeats shared-device snooping, not a forensic attacker holding the PIN. Complements: `sync_devices.revoked` remote-wipe flag checked on every sync contact; device registry + login history per requirements.

## 6. PWA updates and schema evolution

- **Service worker:** Serwist (`serwist` + `@serwist/next`), injectManifest strategy — precached app shell, cache-first static assets, network-only for `/api/sync/*`. There is no framework PWA layer in Next 16.2, so the SW is an owned artifact under `app/sw.ts`.
- **Update flow:** new SW installs and **waits**; the app shows an "Update ready" toast; `skipWaiting()` fires only after the outbox is drained (or the user confirms with a pending-writes warning). Never auto-activate mid-sync.
- **Local migrations:** Dexie `version(n).upgrade()` runs on open, *before* the sync manager starts. Outbox entries record the `schemaVersion` at capture time and are **not** rewritten by upgrades — the server owns interpretation.
- **Server version gate:** every sync request carries `clientBuild` + `schemaVersion`. Below `MIN_SUPPORTED_CLIENT` → `426 Upgrade Required`; the client blocks *new* writes and prompts an update. **Queued writes from a stale client are still accepted:** the server keeps versioned Zod decoders + up-converters per mutation type for the previous 2 schema versions (≥ 30 days). Deploys follow expand/contract, so this is cheap. A payload older than the converter window is moved to `sync_dead_letter` server-side (full payload preserved for manual replay by the operator) and acked `rejected: superseded` — the client archives its copy and unblocks the queue. Data is never silently discarded; it is quarantined with an owner.

## 7. Failure modes & recovery

| Failure | Behavior |
|---|---|
| Interrupted push | Per-mutation idempotency ⇒ blind resend of the whole batch is safe; unacked mutations stay `pending` in the outbox |
| Interrupted pull | Cursor persists atomically with row upserts (single Dexie tx); worst case re-pulls one page of idempotent upserts |
| Clock skew | HLC clamps to `max(physical, lastHlc+1)` ⇒ per-device causality survives any skew; server flags devices whose HLC physical component drifts > 24 h from `received_at` and warns the user; financial dates use server `received_at` |
| Device loss/theft | Everything since last sync is on the server; unsynced work is genuinely lost ⇒ mitigations: persistent "N unsynced · last synced 2h ago" badge that escalates to red, aggressive auto-sync, `sync_devices.revoked` wipe-on-contact, PIN + column encryption for data at rest |
| Storage eviction | `navigator.storage.persist()` requested at install (near-guaranteed for installed PWAs on Android; iOS is weaker); missing `meta` sentinel at boot ⇒ clean full re-bootstrap; the real exposure is an evicted *outbox*, which the sync-nag badge and frequent drains minimize |
| Poison outbox message | After 5 rejections/attempts a mutation is parked to `outbox_dead` **along with later queued mutations touching the same `entityId`** (preserving per-entity order while unblocking the rest of the queue); UI shows "1 record needs attention" with a retry/discard/export flow; server-side equivalents land in `sync_dead_letter` |
| Concurrent tabs | Dexie + a `Web Locks API` mutex ensure a single sync-runner per origin |

## 8. Why this approach wins — and where it honestly hurts

**Wins.** (1) The conflict model matches the data's nature: financial truth is append-only, so the hardest business risk — double-charging or losing money — is solved *structurally*, not by a generic merge heuristic; master data gets the cheap LWW it deserves. (2) Zero new infrastructure: no PowerSync/ElectricSQL/Replicache service, no logical-replication plumbing — three Route Handlers, two counter tables, Dexie. A small team can hold the whole protocol in their head and property-test it. (3) The event log **is** the audit log and student ledger the requirements demand — one mechanism, three deliverables. (4) Per-institute counters make multi-tenancy trivial (cursor, receipt sequence, and RLS all key on `institute_id`). (5) Plain HTTP + JSON — debuggable with curl, replayable from `sync_mutations`.

**Honest weaknesses.**
- **We own a sync protocol.** This is the highest-risk custom code in the system; it demands a simulation test harness (concurrent virtual devices, fault injection) before any real institute goes offline-first. Buying PowerSync would outsource that risk for a fee and a vendor dependency.
- **Row-level LWW loses concurrent field edits** — receptionist A's phone update can be wholly overwritten by B's address update. The conflict archive makes it recoverable and visible, not impossible.
- **The per-institute version counter serializes writes per tenant.** Fine at 50–5,000 students; at 50,000 students with heavy concurrent entry it becomes a hot row (mitigation path: shard the counter per table-group, or move pulls to a change-log table — both are in-protocol evolutions, not rewrites).
- **Poll-based pull, no live queries.** Two online receptionists see each other's work with up-to-minutes latency until a Realtime "poke" channel is added.
- **iOS PWA storage is fragile** (eviction for rarely-used non-installed PWAs); the design mitigates but cannot eliminate unsynced-work loss on a lost or wiped device.
- **Two subsystems** (event application + LWW upsert) means two code paths to test and keep deterministic — the price of matching semantics instead of forcing everything through one CRDT-shaped hole.
