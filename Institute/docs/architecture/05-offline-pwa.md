# 05 — Offline-First PWA Architecture

**Status:** Accepted · **Date:** 2026-07-26 · **Conforms to:** `00-foundations.md` (all ADRs), `context/sync-decision.md` (binding sync spec — this document *expands* it and never contradicts it), `context/nextjs16-brief.md` (Next.js 16.2 idioms).

This document is the engineering spec for everything client-side-offline: the PWA foundation, the Dexie local data layer, the sync engine as a client module, the full protocol walkthroughs, UI read/write composition, the update system, offline auth, online-only boundaries, testing, and local-data security. Where `sync-decision.md` states a rule in one line, this document states the mechanism, the file it lives in, and the failure behavior.

---

## 1. PWA foundation

### 1.1 Web app manifest

Next.js 16.2 serves the manifest as a metadata route: **`src/app/manifest.ts`** (already in the canonical tree). No third-party plugin is involved.

| Field | Value | Why |
|---|---|---|
| `id` | `/` | Stable identity across start_url changes |
| `name` | `Institute ERP` | — |
| `short_name` | `Institute` | ≤ 12 chars for launcher grids |
| `start_url` | `/dashboard?source=pwa` | Lands on the role-aware dashboard; `source=pwa` feeds install analytics |
| `display` | `standalone` | Full app chrome; `fullscreen` rejected (hides OS status bar receptionists need for connectivity/battery) |
| `orientation` | `any` | Receptionists use landscape desktops; teachers use portrait phones |
| `theme_color` / `background_color` | brand tokens from Tailwind config | Splash screen consistency |
| `icons` | 192/512 PNG + 512 `purpose: "maskable"` | Maskable is mandatory for Android adaptive icons |
| `screenshots` | 2 desktop (`form_factor: "wide"`) + 2 mobile | Unlocks Chrome's richer install dialog |
| `shortcuts` | Collect Fee → `/fees/collect`, Mark Attendance → `/attendance/mark`, New Admission → `/students/new` | The three highest-frequency offline actions, one tap from the launcher |

### 1.2 Install UX

- **Chromium (Android/desktop):** intercept `beforeinstallprompt` in a client component (`src/offline/install-prompt.tsx`), suppress the mini-infobar, and surface a persistent **"Install app"** entry in the sidebar footer plus a one-time nudge card on the dashboard *after the first successful bootstrap completes* (installing before local data exists gives a hollow first-run). The nudge explains the actual benefit in this product's terms: "works without internet; fee receipts print even when the line is down."
- **iOS/iPadOS:** no `beforeinstallprompt`. We show a platform-detected instruction sheet (Share → *Add to Home Screen*) with screenshots. This is not cosmetic: on iOS, **installed** home-screen web apps are exempt from Safari's 7-day script-writable-storage eviction that applies to plain browser usage. For staff devices the app *strongly nudges* install on iOS (dismissible, re-shown weekly) because an evicted IndexedDB with a non-empty outbox is lost cash records. Other iOS caveats we design around: no Background Sync API (interval + lifecycle triggers cover it, §4.3), `navigator.storage.persist()` is effectively granted-by-install, and Web Push requires the installed app (fine — push is a notifications-module concern, not a sync dependency).
- Install state (`getInstalledRelatedApps`/`display-mode: standalone` media query) is recorded in `sync_state` and sent as `platform` metadata at device registration.

### 1.3 Service worker: build and registration in this repo

Next.js 16.2 has **no framework PWA/service-worker support** (nextjs16-brief §13), and Turbopack is the default bundler, so the webpack-era `@serwist/next` plugin is off the table (ratified in sync-decision §8). Concretely:

- **Source:** `src/offline/sw.ts`, written against **`serwist`** (core library: `Serwist` class, precache manifest injection point `self.__SW_MANIFEST`, strategy classes).
- **Build:** `scripts/build-sw.mjs` — an esbuild script that (1) bundles `src/offline/sw.ts` → `public/sw.js` (minified, ES2020, no source maps in prod), (2) runs `@serwist/build`'s `injectManifest` to inject the precache manifest (shell route URL + `public/` assets, each with `revision` = content hash or `SW_BUILD`), and (3) embeds two constants via `define`: `SW_BUILD` (the app build id, e.g. `2026.07.26-1`, also used as `clientBuild` in sync requests) and `LOCAL_SCHEMA_VERSION`. Wired as `"build": "node scripts/build-sw.mjs && next build"` in `package.json`; CI runs the same script, so `public/sw.js` is always regenerated, never committed.
- **Registration:** `src/offline/register-sw.ts`, called from a `<ServiceWorkerManager />` client component mounted once in the root `src/app/layout.tsx`. Registers `navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })` — `updateViaCache: 'none'` guarantees the browser always revalidates `sw.js` bytes against the server, which the update gate (§6) depends on. **Registration happens only in production builds**; `next dev` never registers a SW (a stale SW during development is a notorious time sink). Local SW testing uses `pnpm preview` (= `pnpm build && next start`).
- **Hard exclusion:** the fetch handler matches **never touch `/api/v1/sync/*`** — no route registered, and the catch-all/fallback logic explicitly early-returns for that prefix, so requests fall through to the network untouched. A stale SW can therefore never mangle, cache, or replay sync traffic (sync-decision §8, restated here because it is the single most important line in `sw.ts`).
- Navigation preload is enabled (`self.registration.navigationPreload`) so the NetworkFirst navigation strategy doesn't serialize SW boot + network fetch.

### 1.4 The app-shell model on App Router (how offline navigation actually works)

Offline-capable screens are **client components that read Dexie** (sync-decision §2: the server is never on the read path of an offline-capable screen). The document served for them offline is a single precached **shell page**: `src/app/shell/page.tsx` — a client-only page that reads `location.pathname` and renders the matching offline screen via a small explicit route map (`src/offline/shell/route-map.ts`, pattern → lazy-loaded screen component from `src/features/*/components`). The same screen components are embedded in the real App Router routes for online rendering, so there is exactly one implementation of every offline screen; the shell is a thin second entry point, not a second app.

**Trade-offs, decided:**
- *Rejected:* making every offline route a fully client-rendered Next page so any cached document works for all routes — it forfeits RSC + `'use cache'` static shells for the 90% online case and still needs a fallback document for never-visited URLs.
- *Rejected:* runtime-caching every visited route's HTML — unbounded cache, serves stale auth-specific HTML, and unvisited routes still 404 offline.
- *Accepted cost:* the offline route map must be maintained by hand (one line per offline screen). It is short — only the offline-capable surface (§8 lists what's excluded) — and a unit test asserts every map entry resolves to a component and every offline-capable feature registers its routes.

When the Next client router performs a soft navigation offline, the RSC payload fetch fails; Next's documented degradation is a full browser navigation, which the SW answers with the precached shell. So offline soft-navs converge on the shell without custom router hacks.

### 1.5 Precache vs runtime caching, per asset class

| Asset class | Match | Strategy | Cache / bound | Notes |
|---|---|---|---|---|
| App shell document | precache: `/shell` (revision = `SW_BUILD`) | Precache (install-time) | `serwist-precache` | Doubles as the offline navigation fallback |
| Manifest, icons, favicons, print-stylesheet for receipts | precache: `public/` entries from `injectManifest` | Precache | `serwist-precache` | Content-hash revisions |
| Navigations (HTML documents) | `request.mode === 'navigate'` | **NetworkFirst, 3 s timeout → `/shell`** | `pages`, maxEntries 1 (fallback only) | 3 s is the flaky-2G compromise: fast offline boot without hijacking healthy online loads. Navigation preload enabled |
| RSC payloads | `RSC: 1` header or `_rsc` param | **NetworkOnly, never cached** | — | Auth-scoped, per-session content; caching risks cross-user leakage on shared devices. Offline failure degrades to document nav → shell (§1.4) |
| Hashed build assets | `/_next/static/*` (includes `next/font` self-hosted font files) | CacheFirst | `static-assets`, maxEntries 250, 1 y | Immutable by content hash; self-healing across deploys without build-time enumeration |
| Optimized images | `/_next/image*` + Supabase Storage public URLs | StaleWhileRevalidate | `images`, maxEntries 150, 30 d | Student photos are viewed-then-cached, never bulk-replicated (§2.4) |
| Sync endpoints | `/api/v1/sync/*` | **Bypass — no SW handling at all** | — | Binding, sync-decision §8 |
| Other `/api/v1/*` (exports, webhooks) | prefix | NetworkOnly | — | Online-only features fail fast offline with a typed error the UI expects |
| Server Actions | POST | Not intercepted | — | SW fetch routing handles GET only |

---

## 2. Local data layer

### 2.1 Database naming and per-user namespacing

**One Dexie database per (institute, user):** `ierp/${instituteId}/${userId}`, created at first login on the device. This implements sync-decision §7's outbox namespacing at the database level rather than with a key prefix.

*Trade-off:* on a shared reception desktop with two receptionist accounts, the mirror is stored twice (bounded — role-scoped subset, §2.4). In exchange: a user can never read or flush another user's queue by construction; the at-rest encryption key hierarchy (§10) is cleanly per-user; and remote revocation / logout purge is `indexedDB.deleteDatabase(...)` of one name with no cross-user collateral. *Rejected:* shared mirror + per-user outbox — saves disk but forces row-level ownership checks on every read and a shared data key, which guts the PIN-wrap model.

### 2.2 Schema definition (Dexie v4, `src/offline/db.ts`)

Store names and field names are **identical to Postgres `@@map` output** (sync-decision §2). Index strings below are the actual Dexie schema (primary key first; `[a+b]` = compound index). Only indexed fields are listed — Dexie stores full row images regardless.

```ts
// src/offline/db.ts — LOCAL_SCHEMA_VERSION lives here and is the
// `schemaVersion` sent on every sync request. Mirror stores enumerate every
// SYNC-marked table in 02; role buckets (§2.5) decide which arrive populated.
db.version(LOCAL_SCHEMA_VERSION).stores({
  // ---- mirror: category M (mutable master) ----
  students:            'id, admission_no, status',   // the class/section/batch triple lives on enrollments, not here
  guardians:           'id, student_id',
  student_phones:      'id, student_id',             // offline admission needs these two — M per 02 open question 1
  enrollments:         'id, student_id, [class_id+section_id+batch_id]',
  student_subjects:    'id, enrollment_id',
  teachers:            'id, employment_status',
  teacher_assignments: 'id, teacher_id, [class_id+section_id+batch_id]',
  classes:             'id', sections: 'id, class_id', batches: 'id',
  subjects:            'id',                          // institute-global — no class linkage (02 §3.5)
  // ---- mirror: category S (singleton natural-key merge) ----
  // Teacher attendance is NOT a separate store: same two tables, sheet_type='teacher'
  // (02 §5.2, sync-decision §4); the [sheet_type+attendance_date] index is the teacher-day lookup.
  attendance_sheets:   'id, attendance_date, [class_id+section_id+batch_id+attendance_date], [sheet_type+attendance_date]',
  attendance_entries:  'id, sheet_id, [sheet_id+student_id], [sheet_id+teacher_id]',
  mark_entries:        'id, test_session_id, [test_session_id+student_id+subject_id]',
  // ---- mirror: category F (append-only financial) ----
  fee_payments:        'id, student_id, intended_invoice_id, collected_at, recorded_at, status',
  payment_voids:       'id, payment_id',
  expense_vouchers:    'id, expense_date, category_id',
  // ---- mirror: category R (pull-only reference) ----
  fee_invoices:        'id, student_id, due_date, [student_id+status]',
  fee_invoice_items:   'id, invoice_id',
  payment_allocations: 'id, payment_id, invoice_id',  // ledger display
  fee_structures:      'id', fee_structure_items: 'id, fee_structure_id',  // items carry the amounts
  student_fee_assignments: 'id, enrollment_id', student_discounts: 'id, student_id',
  late_fee_rules:      'id',
  expense_categories:  'id',                          // offline voucher entry needs the category list
  academic_sessions:   'id', class_schedules: 'id, teacher_id',
  test_sessions:       'id', tests: 'id, test_session_id',
  grading_schemes:     'id', grading_scheme_bands: 'id, grading_scheme_id',
  salary_payslips:     'id, teacher_id',
  announcements:       'id, expires_at', announcement_targets: 'id, announcement_id',
  institute_settings:  'id',
  // ---- infra (client-only; sync-decision §3.3) ----
  outbox:              '++mutationId, status, nextAttemptAt, *entityIds',
  outbox_dead:         'mutationId, *entityIds',
  sync_state:          'key',
  session_cache:       'key',
});
```

Conventions: optimistic rows carry `_pending: true` and `_hlc`; no local FK enforcement (server rebase validates integrity); every mirror row keeps the server's `version`, `row_version`, `hlc`, and (category M) `field_hlc` so the client can render conflict hints but **never merges locally** — merge authority is exclusively server-side. No Dexie index is ever declared on an encrypted field (§10).

### 2.3 Versioned local migrations

- `LOCAL_SCHEMA_VERSION` is a single integer constant, bumped in the same PR as any Dexie store change, and mirrored into `sync_devices.client_schema_version` at each sync.
- Migrations are `db.version(n).stores({...}).upgrade(tx => ...)` chains, run **at boot, before the sync loop starts** (sync-decision §8). The upgrade gate in `src/offline/db.ts` blocks the app shell on a migration spinner — sync never runs against a half-migrated store.
- **Mirror stores are disposable:** a migration may simply drop a mirror table and mark its bucket for re-bootstrap (`sync_state.pendingResetBuckets`) — the server is authoritative and re-download is cheap at academy scale. This is the default migration strategy; row-by-row `upgrade()` transforms are reserved for infra tables.
- **The outbox is never rewritten** (graft G2). Entries keep their capture-time `opSchema`; the server up-converts (last 2 generations, ≥ 30 days). A Dexie migration therefore never touches `outbox`/`outbox_dead` rows beyond adding indexes.
- Downgrade (user opens an older build against a newer local schema) is refused: Dexie throws `VersionError`, the app shows a "please update the app" screen and forces the SW update check. We never attempt backward migrations.

### 2.4 Storage budget and eviction handling

Sizing (uncompressed row images; encrypted fields add ~30% on the marked tables):

| Bucket | Typical academy (500 students) | Large (5,000 students) | Notes |
|---|---|---|---|
| students + guardians + enrollments | ~3 MB | ~30 MB | encrypted-field overhead applies |
| fee_invoices + fee_payments (3 y history) | ~9 MB | ~90 MB | biggest bucket; see open question Q1 |
| attendance (2 y, exception-based) | ~2 MB | ~20 MB | exceptions only — small by design |
| marks + test_sessions | ~1 MB | ~10 MB | teacher scope is far smaller |
| reference + infra + outbox | < 1 MB | ~2 MB | outbox drains continuously |
| **Total (receptionist/admin scope)** | **~16 MB** | **~150 MB** | comfortably inside Chromium quotas (~60% of disk); watch iOS |

Teacher scope is 5–20× smaller (assigned groups only). Policy:

1. `navigator.storage.persist()` is requested at first login and again at install; result recorded in `sync_state.persisted`. Denial is non-fatal but surfaces a warning row in the device dashboard.
2. `navigator.storage.estimate()` runs at each sync-loop tick; **≥ 80% usage** raises a persistent amber banner and a `device.storage.warning` client log; **≥ 95%** blocks new *non-financial* offline writes (fee/attendance capture is never blocked — same priority order as auth grace, §7).
3. **Eviction detection:** a sentinel (`sync_state.key = 'sentinel'`) is written at registration. Missing sentinel at boot ⇒ storage was wiped ⇒ clean re-registration + `/bootstrap` (sync-decision §9). The unsynced-work loss is visible via the server-side device dashboard (`last_seen_at`, last acked `mutationId`).
4. **No binary blobs in Dexie.** Photos/documents are online-only uploads; viewed images ride the SW image cache (bounded, evictable without data loss).

### 2.5 Per-role partial replication

Pull buckets are computed server-side from the session (sync-decision §5); the client's only job is to (a) know which mirror tables it expects populated per role — the shell hides screens whose buckets are absent — and (b) honor `resetBuckets`/`scopeVersion` resets. The role→bucket table in sync-decision §5 is normative; this doc adds the client behavior: on `scopeVersion` bump (e.g., teacher gains a class), the client drops listed tables, re-bootstraps them via `POST /api/v1/sync/bootstrap` `{ table, page }`, and only then resumes delta pulls — reads keep serving the old data until the swap commits (each bootstrap page applies in one Dexie transaction).

---

## 3. The sync engine as a client module

Files (all under `src/offline/`, per foundations tree): `db.ts` (schema + migrations), `outbox.ts` (enqueue + state machine), `sync-client.ts` (push/pull/bootstrap runner), `hlc.ts` (hybrid logical clock), `crypto.ts` (§10), `sw.ts` (Serwist source), `triggers.ts` (event wiring), `shell/` (§1.4).

### 3.1 Outbox lifecycle state machine

Terminology mapping (task ↔ spec): *pushing* = `inflight`; *acked* entries are **deleted** (pruned by `lastMutationId`), not stored; *conflicted* is **not an outbox state** — conflicts are resolved server-side (field LWW / union merge) and archived to `sync_conflicts`, so from the outbox's perspective a conflicting mutation is simply *applied*; *poisoned* = `dead` (moved to `outbox_dead`), with dependents `parked`.

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue() — one Dexie tx with optimistic mirror rows
    pending --> inflight: sync runner takes FIFO batch (≤200 / ≤800 KB)
    inflight --> [*]: status applied | skipped | held → pruned when mutationId ≤ lastMutationId
    inflight --> pending: transient failure (5xx, network, deadlock)\nattempts++, nextAttemptAt = backoff
    inflight --> pending: 409 SYNC_SEQUENCE_GAP → resend from {expected}
    inflight --> dead: deterministic reject (VAL_*, PERM_*, SYNC_SUPERSEDED)\nwatermark advanced server-side
    pending --> parked: entityIds overlap with a dead entry
    dead --> [*]: user/admin discards, or re-enqueue-as-new after fix
    parked --> pending: blocking dead entry resolved
```

Details that make this safe:

- `mutationId` is Dexie auto-increment — gap-free, per-device, monotonic; it is the FIFO order and the idempotency key (`(deviceId, mutationId)` server-side).
- `held` results (G1) count as delivered: the watermark advances, the entry is pruned; the *mirror row* arrives via pull with `status: 'held'` and drives the per-record UI badge. The client does not keep held work in the queue — resolution is an admin task, not a retry.
- Parking is computed by `entityIds` overlap (`*entityIds` multi-entry index): if mutation 4105 (edit student S) dies, a later 4109 touching S parks; unrelated 4106–4108 continue. This mirrors the server-side parking rule so client and server agree on what is stuck.
- Dead entries retain the full encrypted payload and the server error envelope; the queue drawer (§5.4) shows them with reasons and a "copy details for support" affordance.

### 3.2 Triggers

| Trigger | Mechanism | Debounce/interval |
|---|---|---|
| Connectivity regained | `window 'online'` + a real `HEAD /api/v1/sync/pull` probe (navigator.onLine lies) | immediate |
| Post-mutation | `enqueue()` schedules a run | 5 s debounce; **`fees.recordPayment` bypasses the debounce** (cash wants the shortest at-risk window) |
| Foregrounded | `visibilitychange → visible` | immediate |
| Steady-state | timer while online | 60 s |
| Background Sync | one-shot `sync` registration (`'ierp-outbox'`) fired by the SW when connectivity returns with the page closed; SW posts a message to a client or, if none, runs a minimal push-only pass in the SW using the same `sync-client` core (bundled into `sw.ts`) | Chromium only; Safari/Firefox rely on the other triggers |
| Boot | after migrations + unlock | immediate |

A **Web Locks** mutex (`navigator.locks.request('ierp-sync', ...)`) guarantees a single runner across tabs and between page and SW contexts. Every run is push-then-pull.

### 3.3 Backoff

Transient failures back off per-queue (not per-entry — FIFO means head-of-line blocking is intended): `delay = min(5s · 2^attempts + jitter(0–1s), 24h)`, stored as `nextAttemptAt` on the head entry. Any *trigger-class* event (online, visibility, new mutation) resets the timer and retries immediately — backoff protects the server from a tight loop, not from the user. Deterministic rejects never retry (they dead-letter and the watermark advances, so the queue cannot wedge — sync-decision §5).

---

## 4. Protocol walkthroughs

All diagrams use the real endpoints (`/api/v1/sync/push|pull|bootstrap|register-device`) and the real result vocabulary (`applied | skipped | held | rejected`).

### 4.1 Clean sync

```mermaid
sequenceDiagram
    participant UI as UI (client component)
    participant OB as Dexie: outbox + mirror
    participant SR as sync runner (Web Lock held)
    participant PU as POST /api/v1/sync/push
    participant PL as POST /api/v1/sync/pull
    participant PG as Postgres
    UI->>OB: enqueue(type,args) + optimistic rows (_pending) — one tx
    OB-->>UI: liveQuery re-render (instant)
    Note over SR: trigger: 5s debounce (or immediate for payments)
    SR->>PU: {deviceId, schemaVersion, mutations 4101..4103}
    PU->>PG: per mutation: dedupe → rebase handler → counter += n → audit(source:'sync')
    PU-->>SR: results[applied…], lastMutationId=4103, minSchemaVersion
    SR->>PL: {cursor:184223, scopeVersion, epoch}
    PL->>PG: per bucket WHERE row_version > 184223 LIMIT 1000
    PL-->>SR: changes (incl. own writes, canonical), cursor=184307, hasMore:false
    SR->>OB: one tx: upsert rows, drop _pending, persist cursor, prune outbox ≤ 4103
    OB-->>UI: liveQuery re-render (canonical data, official numbers)
```

### 4.2 Conflicting student edit (field-level LWW; push order ≠ winner)

Receptionist device `K7QX` fixes student S's **phone** at 09:10 offline. Admin device `M2ZP` fixes S's **address and phone** at 09:00 offline (earlier edit) but syncs *later*.

```mermaid
sequenceDiagram
    participant A as Device K7QX (phone @ hlc 09:10)
    participant S as push → master.update handler
    participant B as Device M2ZP (address+phone @ hlc 09:00)
    A->>S: master.update{changedFields:[phone], baseVersion:5, hlc:09:10}
    S->>S: baseVersion==version(5) → fast path: apply, version→6, field_hlc.phone=09:10
    B->>S: master.update{changedFields:[address,phone], baseVersion:5, hlc:09:00}
    S->>S: baseVersion 5 ≠ 6 → per-field HLC compare
    S->>S: address: no newer field_hlc → APPLY (09:00)
    S->>S: phone: incoming 09:00 < stored 09:10 → DROP incoming
    S->>S: archive loser {field:phone, losing_value:B's, losing_hlc:09:00, winning_hlc:09:10} → sync_conflicts
    S-->>B: {status:'applied', effects:{rowVersions:[…]}}  // partially-applied is still 'applied'
    Note over A,B: both devices pull row v7: A's phone + B's address — disjoint edits both survive
    Note over S: admin review screen lists the dropped phone value; restoring it issues a NEW master.update
```

Key expansions over the one-liner in sync-decision §6: a partially-applied `master.update` still acks `applied` (per-field outcomes are recorded in `sync_mutations.result` and `sync_conflicts` — the client needs no special handling); the server caps HLC physical time at `serverNow + 5 min` before comparison, so a fast device clock cannot manufacture wins — past-dated HLCs are legitimate offline captures and compare as-is (this walkthrough depends on it), bounded by the > 24 h `SYNC_CLOCK_SKEW` rejection.

### 4.3 Two receptionists collect the same fee offline (double-payment guard, end-to-end)

```mermaid
sequenceDiagram
    participant R1 as R1 · device K7QX
    participant R2 as R2 · device M2ZP
    participant PU as push → fees.recordPayment (SERIALIZABLE)
    participant NS as number_sequences
    participant AD as Admin · held-payments screen
    R1->>R1: offline: payment uuid p1, invoice INV-7, 350000 paisa\nprints PRV-K7QX-000124 ("provisional" footer + QR of p1)
    R2->>R2: offline: payment uuid p2, SAME invoice INV-7\nprints PRV-M2ZP-000041
    R1->>PU: mutation {p1…}
    PU->>PU: no confirmed payment for (student, INV-7) → apply
    PU->>NS: UPDATE … RETURNING → RCP-2026-000891 (in same tx)
    PU-->>R1: applied, effects.receiptNo=RCP-2026-000891 → invoice settled
    R2->>PU: mutation {p2…}
    PU->>PU: confirmed payment exists, other device, same (student, invoice), <7d\n→ persist p2 status='held' (FEE_POSSIBLE_DUPLICATE)\nNO receipt number consumed · NO invoice allocation · resolution task raised
    PU-->>R2: {status:'held', reason:'FEE_POSSIBLE_DUPLICATE'} — watermark advances
    Note over R2: pull delivers p2 with status 'held' → amber badge on the record;\nR2's screen: "Receipt PRV-M2ZP-000041 is under admin review"
    AD->>PU: resolve p2 — CONFIRM: allocate receipt number NOW, apply as advance credit\nor VOID/REFUND: never numbered — zero sequence gap, cash returned to guardian
    Note over AD: either way: audit_logs row, SMS to guardian via after(), task closed
```

Layer recap (all three guards are live simultaneously): same-device double entry is blocked by the optimistic settled invoice; retries are killed by `(deviceId, mutationId)` dedupe returning the stored result; cross-device duplicates land `held` (graft G1) so no official gapless receipt number is ever minted for money that may be refunded.

### 4.4 Attendance marked by two devices for the same class-day

Natural key: `uq_attendance_sheets_institute_id_class_id_section_id_batch_id_date`. Exception-based: only deviations from *present* exist as entries.

```mermaid
sequenceDiagram
    participant T as Teacher device (09:00)
    participant R as Receptionist device (09:30)
    participant H as push → attendance.markSheet handler
    T->>T: offline sheet s_T (uuid) for (11th, A, 2026-27, 2026-07-26)\nexceptions: S3=absent, S9=absent
    R->>R: offline sheet s_R (different uuid), SAME natural key\nexceptions: S3=leave, S17=late
    T->>H: attendance.markSheet{sheetId:s_T, entries…}
    H->>H: upsert on natural key → s_T becomes canonical; entries S3=absent, S9=absent
    H-->>T: applied, effects.sheetId=s_T
    R->>H: attendance.markSheet{sheetId:s_R, entries…}
    H->>H: natural key exists → merge into s_T (s_R never inserted)
    H->>H: union of exceptions: +S17=late\noverlap S3: per-student HLC LWW → 09:30 'leave' wins;\nloser ('absent'@09:00) → sync_conflicts
    H-->>R: applied, effects.sheetId=s_T  ← canonical id
    Note over R: client drops _pending s_R; pull upserts s_T + 3 entries
    Note over T,R: both devices converge: exactly ONE sheet — S3=leave, S9=absent, S17=late
    Note over H: later correction "S3 back to present" = explicit status:'present' override entry\n(never a delete) so it propagates and wins by HLC
```

### 4.5 Receipt numbering reconciliation (including lost ack)

```mermaid
sequenceDiagram
    participant D as Device K7QX
    participant PU as push handler
    participant PL as pull
    D->>D: offline payment, localReceiptSeq→124\nslip printed: PRV-K7QX-000124 + QR(payment uuid)
    D->>PU: mutation 4102 fees.recordPayment{provisionalReceiptNo:'PRV-K7QX-000124'}
    PU->>PU: apply; number_sequences UPDATE…RETURNING → RCP-2026-000891\nrow stores BOTH receipt_no and provisional_receipt_no
    PU--xD: ack lost (network drop after server commit)
    D->>PU: retry mutation 4102 (blind resend is safe)
    PU-->>D: {status:'skipped', effects:{receiptNo:'RCP-2026-000891'}}  ← stored result, SAME number
    D->>D: record updated: official number shown, PRV kept as searchable alias
    D->>PL: pull → canonical fee_payments row (both numbers) replaces optimistic row
    Note over D: reprint offline-or-online now shows RCP-2026-000891;\nledger + guardian SMS reference the official number;\nQR/PRV remain resolvable for slips already handed out
```

Numbers are gapless per institute and ordered by **server apply time** — chronology across devices is intentionally the server's, not the devices' (sync-decision §6, pre-allocated ranges rejected).

---

## 5. Read/write paths in the UI

### 5.1 The composition rule (decide once, apply everywhere)

| Data | Read primitive | Why |
|---|---|---|
| Mirrored data (categories F/M/S/R) | **`useLiveQuery` (dexie-react-hooks) directly** — Dexie is the source of truth | Reactive to sync writes for free; zero staleness logic; works offline by construction |
| Online-only data (reports, question bank, dashboards' server aggregates, audit logs) | **TanStack React Query** over Route Handlers / RSC-passed initial data | Server is the only source; RQ gives caching, retries, pagination |
| RSC-rendered online pages | direct DAL calls in server components with `'use cache'` + `cacheTag`, invalidated by `updateTag` in Server Actions | Standard Next 16 path for the non-offline surface |

**Rejected:** wrapping Dexie reads in React Query (`queryFn: () => db.students...`) — two caches over one store means manual invalidation on every sync pull, which is exactly the class of staleness bug `liveQuery` exists to delete. React Query's role in offline screens is limited to *online-only enrichments* (e.g., a "server-verified balance" refresh button), and those queries keep RQ's default `networkMode: 'online'` so they pause rather than error offline.

### 5.2 Single write path for offline-capable mutations

Offline-capable modules write through the outbox **even when online**. `src/features/<module>/mutations.offline.ts` exports typed enqueuers that validate with the same Zod schemas in `schemas.ts` (ADR-9: Zod at every boundary — enqueue is a boundary), then call:

```ts
// src/offline/outbox.ts
export function enqueue<T extends MutationType>(input: {
  type: T; opSchema: number; args: MutationArgs[T];
  entityIds: string[];            // parking + per-record status derivation
  optimistic: (tx: Dexie.Transaction) => Promise<void>;  // mirror writes, same tx
}): Promise<{ mutationId: number }>;
```

*Rejected:* dual path (Server Action when online, outbox when offline). Two code paths for the money-critical flows, a race at connectivity flaps, and read-your-own-writes would differ by network state. The cost of single-path — up to ~5 s before a write reaches the server (0 s for payments) — is invisible because the UI reads Dexie. Online-only modules (§8) use ordinary Server Actions and never touch the outbox.

### 5.3 Optimistic UI

Optimistic mirror rows (`_pending: true`) render identically to synced rows except for the status chip. Provisional receipt slips render from the optimistic row with the mandated footer. On ack + pull, the canonical row replaces the optimistic one in a single Dexie transaction, so `liveQuery` re-renders atomically — the user sees `PRV-K7QX-000124` become `RCP-2026-000891` in place, never a flicker of absence.

### 5.4 Sync-status indicators

- **Per-record chip**, derived (no stored status field) by `useRecordSyncStatus(entityId): 'pending' | 'synced' | 'held' | 'parked' | 'failed'` — membership in `outbox`/`outbox_dead` via the `*entityIds` index, `_pending` flag, and mirror `status='held'`. Chips appear on list rows and detail headers for payments, attendance sheets, admissions, and edits.
- **Global badge** in the top nav (spec'd in sync-decision §9): `N unsynced · last synced Xh ago`; neutral < 1 h, amber ≥ 1 h or any `dead`, red ≥ 24 h or storage ≥ 95% or auth grace expired. Clicking opens the **queue drawer**: FIFO list with per-entry state, attempts, next retry, dead-letter reasons, and manual "Sync now".
- **Connectivity itself is not the headline** — a device can be online with a wedged queue or offline with an empty one. The badge reports *unsynced work*, which is the thing the owner actually fears losing.

### 5.5 Review surfaces (admin)

| Surface | Route (shell in `src/app/(institute)/…`) | Backing data | Actions |
|---|---|---|---|
| Held payments | `fees/held-payments` (fees module owns it; `fees:approve`) | `fee_payments status='held'` + resolution tasks | Confirm (allocates number, applies credit) / Void-refund (never numbered) — §4.3 |
| Sync conflicts | `settings/sync-conflicts` | `sync_conflicts` | Dismiss; **Restore value** = issues a fresh `master.update` (a normal audited mutation — never a raw DB write) |
| Dead letters | `settings/sync-dead-letters` | `sync_dead_letters` + `sync_mutations` | Inspect payload, re-replay after server fix (by id — B's escape hatch), or discard with reason |
| Devices | `settings/devices` | `sync_devices` | Revoke (`revoked_at` → remote purge), staleness view (`last_seen_at`), schema-version fleet histogram (feeds §6.3) |

All four are online-only screens (they read server tables, category O).

---

## 6. Updates: SW lifecycle, version gates, safe rollout, kill switch

### 6.1 SW update policy — decided: user-prompted activation, never auto-skipWaiting

New `sw.js` bytes install in parallel and **wait**. `<ServiceWorkerManager />` detects `registration.waiting`, shows a non-blocking "Update ready — Restart app" toast; on accept it (1) attempts an outbox flush if online, (2) posts `SKIP_WAITING`, (3) reloads on `controllerchange`. **Auto-`skipWaiting` is rejected** (binding, sync-decision §8): activating mid-session can swap the shell under a half-written form or mid-queue flush; with cash capture on the line, the user chooses the restart moment. Natural activation still happens when all tabs close (standard browser behavior), so passive users converge within a day. Update checks: `registration.update()` on boot, on `visibilitychange`, and every 60 min — plus `updateViaCache: 'none'` so checks always hit the server.

### 6.2 The triple version gate

| Version | Carried where | Compared against | On violation |
|---|---|---|---|
| `clientBuild` (= `SW_BUILD`, e.g. `2026.07.26-1`) | every sync request | server `minClientBuild` (returned in every push/pull response) | `426 SYNC_UPGRADE_REQUIRED` → freeze *new* writes (outbox intact), force SW update cycle, reload |
| `schemaVersion` (= `LOCAL_SCHEMA_VERSION`) | every sync request + `sync_devices.client_schema_version` | server `MIN_CLIENT_SCHEMA` (`minSchemaVersion` in responses) | same 426 flow; after reload, Dexie migrations run, then the frozen queue pushes |
| `opSchema` (per mutation type) | each outbox entry, frozen at capture | server up-converters (last 2 generations, ≥ 30 d) | unconvertible → `rejected: SYNC_SUPERSEDED`, server dead-letter with full payload, admin replay screen |

The three are deliberately independent: a device can run a new build with old queued `opSchema` payloads (post-update flush), or an old build against a newer server (grace window). The gate is evaluated at boot and on **every** sync response, so a stale client that comes online after weeks is corrected on first contact.

### 6.3 Safe rollout of a breaking change with queued offline writes (runbook, binding)

1. **Expand:** ship the server migration additively (new columns nullable/defaulted; old columns kept). Deploy handlers that accept both `opSchema` *n* and *n+1*, with the `v(n)→v(n+1)` up-converter in `src/server/services/sync/upconvert/`.
2. Ship the client build that emits `opSchema` *n+1* and bumps `LOCAL_SCHEMA_VERSION` if the mirror changed. SW rollout proceeds via §6.1.
3. **Wait ≥ 14 days** (the offline-work window) *and* confirm via the devices dashboard (`client_schema_version` histogram, `last_seen_at`) that the fleet has converged. Devices offline the whole window still succeed afterward because their queued *n* payloads up-convert.
4. **Contract:** raise `MIN_CLIENT_SCHEMA`/`minClientBuild`; only then drop old columns/converters (converter retention never < 30 days). Stragglers older than two generations dead-letter to `SYNC_SUPERSEDED` — quarantined with payloads preserved and an owner (the admin replay screen), never silently dropped.

The rule that makes this safe is G2: queued mutations are **never rewritten client-side**, so no fleet-wide client bug can corrupt captured financial intents during a migration.

### 6.4 Kill switch

Every push/pull response carries a `control` block sourced from a platform-level `client_flags` table (scopable per institute or global): `{ killSwitch: 'none' | 'pause-sync' | 'freeze-writes' | 'disable-offline', message }`.

| Level | Client behavior | Use case |
|---|---|---|
| `pause-sync` | Stop push/pull loops; local capture continues | Server-side incident; protect the DB while devices keep working |
| `freeze-writes` | Block *new* offline writes (banner with `message`); outbox preserved; sync continues | A client bug is producing bad mutations — stop the bleeding, drain the good queue |
| `disable-offline` | Unregister the SW, go online-only; **Dexie + outbox preserved untouched** for later replay | Catastrophic SW/local-data bug |

Because `/api/v1/sync/*` bypasses the SW entirely, the kill switch is reachable even when the SW itself is the broken component. No level ever purges the outbox — captured cash records outlive every emergency lever except explicit device revocation.

---

## 7. Offline auth and device registration (recap + client mechanics)

Policy is owned by sync-decision §7; restated here only where the client implements it:

- 15-min access JWT + rotating refresh (30-day absolute); each refresh writes the `session_cache` snapshot (userId, role, permission catalog version, scope descriptor, `offlineGraceUntil = now + 14d`). Offline route guards and `enqueue()` consult the snapshot + the static permission catalog (ADR-5 — in-bundle, zero staleness).
- Past `offlineGraceUntil`: **capture-only mode** — `fees.recordPayment` and `attendance.markSheet` still enqueue behind a persistent re-login banner; everything else read-only; pushes blocked until re-auth. Safe because every mutation is re-authorized server-side at replay against *current* permissions (revocations become per-mutation `PERM_FORBIDDEN` dead letters with visible reasons).
- Sync requests authenticate with the JWT in the `Authorization` header (no cookies — SW/Background-Sync friendly).

**Device registration flow (first login on a device, online required):** login → `POST /api/v1/sync/register-device { platform, clientBuild }` → `{ deviceId, deviceCode }` persisted to `sync_state` → **PIN setup** (6-digit; derives the KEK and wraps the data key, §10) → paged `/bootstrap` per bucket with progress UI → `sync_state.cursor` set → app usable offline. A device is one browser profile on one machine; the same physical PC with two receptionist logins yields one `sync_devices` row per user-profile pair (matching the per-user Dexie DB, §2.1). Revocation: `revoked_at` set by admin → next server contact returns `401 SYNC_DEVICE_REVOKED` → client purges its Dexie DBs, Cache Storage entries, and unregisters.

---

## 8. Intentionally online-only, and the offline UX for each

The list is fixed by sync-decision §10; this table adds the *decided UX* per feature. Two global patterns: **disabled-with-reason** (control visible, disabled, tooltip "Requires internet — reconnect to use") and **ghost page** (route reachable offline, renders a purposeful empty state with the same reason plus what *is* available offline).

| Feature | Decision | Offline UX |
|---|---|---|
| AI paper generation, question bank, paper printing | Online-only (server + provider round-trips; heavy content) | Ghost page; teachers see their *test sessions* (mirrored, category R) but not the bank |
| SMS/push dispatch, announcement creation & scheduling | Online-only (dispatch is server-side jobs; announcements are pull-only category R) | Read mirrored announcements offline; "New announcement" disabled-with-reason |
| Reports & exports (PDF/Excel/CSV), report cards | Online-only (server-rendered; correctness requires authoritative aggregates) | Ghost pages; student **ledger view** works offline from the mirror with an "as of last sync HH:mm" badge |
| Official receipt PDF / reprint via server | Online-only | **Provisional slip and official-number reprints print offline** as client-side HTML + print CSS (`window.print()`) — printing cash receipts can never depend on connectivity. Class registers and attendance sheets get the same client print treatment |
| File/photo/document uploads | Online-only (no blobs in Dexie, §2.4) | Admission form completes offline without photo; photo slot shows "add when online" (see open question Q2) |
| Fee-structure & grading edits, payment voids, all `approve` actions | Online-only (sync-decision: LWW on prices would silently reprice invoices; approvals need authoritative state) | Disabled-with-reason; held-payment and conflict queues show counts offline but resolve online |
| Dashboard financial aggregates | Server widgets online; offline degrades to **local-mirror figures** with the "as of last sync" badge | Automatic swap; no dead widgets |
| User/device/role management, super-admin platform, audit browsing | Online-only | Disabled-with-reason |

Everything else — admissions, profile/guardian edits, student search, attendance (student + teacher), fee collection + slip printing, expense voucher entry, marks entry, class registers — is fully offline (sync-decision §10, restated as the contract the shell route map implements).

---

## 9. Testing strategy for offline

| Layer | Tooling | What it proves |
|---|---|---|
| Unit | Vitest + `fake-indexeddb` | HLC monotonicity & clamp behavior; outbox FIFO + auto-increment gaplessness; backoff math; enqueue atomicity (outbox entry + optimistic rows commit/abort together); route-map completeness (§1.4) |
| Property-based | `fast-check` over generated multi-device histories | **Convergence invariants**: field-LWW merge is commutative/idempotent across arrival orders; attendance union-merge yields one sheet per natural key with deterministic entries; replaying any prefix of a device's queue twice equals once (idempotency); total applied payment sum is invariant under interleaving; receipt numbers are gapless and unique per institute under concurrent pushes |
| Sync integration | Vitest against real Postgres (Testcontainers in CI) hitting the actual Route Handlers | Rebase handlers under `SERIALIZABLE` (incl. retry-on-serialization-failure); held-payment guard; `409 SYNC_SEQUENCE_GAP` resume; up-converter chains; watermark-advance on deterministic reject; scope/epoch resets |
| E2E | Playwright: `context.setOffline(true)`, **two browser contexts = two devices**, `pnpm preview` build with the real SW | The five §4 walkthroughs verbatim as specs; offline boot to shell < 3 s; provisional→official receipt swap visible in UI; per-record chips and global badge transitions; conflict-review restore issues a new mutation |
| SW lifecycle | Playwright + serving a modified `sw.js` (v2) mid-test | Waiting-SW toast; no auto-activation; flush-then-SKIP_WAITING order; `updateViaCache: 'none'` revalidation; sync endpoints observably bypass the SW (request never hits Cache Storage) |
| Chaos | Playwright route interception + a fault-injecting proxy in front of the dev server | **Ack loss after server commit** (retry returns `skipped` with same receipt number); 5xx storms (backoff, no duplicate application); kill the page mid-push (reopen resumes from watermark); clock skew (mock `Date` ± hours → `SYNC_CLOCK_SKEW` path); storage eviction (delete the Dexie DB mid-run → sentinel-triggered re-registration); kill-switch levels honored |
| CI gate | GitHub Actions job `offline-suite` (unit + property + sync integration always; E2E on a Chromium matrix) | Required check on `main`; the property suite runs with a fixed seed plus a rotating nightly seed to keep exploring interleavings |

The property layer is the one most teams skip and the one this product cannot: the merge functions (`field-LWW`, attendance union) are pure and small — exactly the shape property testing eats. A hand-picked example test would never have found "push order ≠ HLC order" bugs; a generator of `(device, edit, syncTime)` triples finds them in seconds.

---

## 10. Storage and security of local data

Honest threat model first (per sync-decision §7): field-level encryption at rest **deters shared-device snooping, not forensics**. The real mitigations are the role-scoped minimal mirror, the 14-day window, and remote revocation. Within that frame:

- **What is encrypted (AES-GCM-256, per-field, in `src/offline/crypto.ts`):** CNIC/B-Form values, guardian phone numbers, teacher salary fields — exactly the sync-decision list — in both **mirror rows and outbox `args`** (queued mutations contain the same PII as the rows they create). Everything else (names, ids, amounts, statuses, dates) is plaintext: Dexie cannot index ciphertext, and local ledger math needs `*_paisa` readable. No Dexie index is ever declared on an encrypted field (enforced by a schema lint test).
- **Key hierarchy:** a random 256-bit data key per (device, user) is generated at registration and **dual-wrapped**: (a) by a KEK derived from the 6-digit app PIN via PBKDF2-SHA-256, 310k iterations (offline unlock path — held in memory after unlock, re-lock after 12 h idle or explicit lock); (b) by a server-held per-device recovery wrap returned only after a fresh online re-authentication (PIN-forgotten path — the user re-authenticates online, the server releases the recovery wrap, the client unwraps and re-wraps under a new PIN). The server never sees the data key in the clear and never holds ciphertext, so the recovery wrap does not give the server read access to device data; what it prevents is a forgotten PIN stranding an unsynced cash queue.
- **Cache Storage contains no personal data by construction:** precache = shell + static assets; runtime caches = hashed build assets and images; API responses are never cached (§1.5). The only PII-bearing store is IndexedDB, which is the one under the crypto regime.
- **Wipe paths:** logout (user-initiated, with an "unsynced work will be lost" interstitial showing the exact queue) → delete the per-user Dexie DB; revocation (`401 SYNC_DEVICE_REVOKED`) → delete all Dexie DBs, purge Cache Storage, unregister SW; eviction (sentinel missing) → clean re-registration.
- **Transport & context:** HTTPS only (secure-context requirement for SW/crypto APIs is automatic on Vercel); JWTs in memory + refresh flow per the auth doc; sync endpoints rate-limited per device via `@upstash/ratelimit` (sync-decision §5).
- **Residual risks accepted and documented:** a device owner with DevTools reads plaintext fields (names, balances) — mitigated by role-scoped mirrors and revocation, not solvable client-side; browser-profile sync could replicate IndexedDB to a user's other machines (staff devices should use non-synced profiles — an ops checklist item, not an architectural control).

---

## Open questions

| # | Question | Why it matters | Provisional stance until answered |
|---|---|---|---|
| Q1 | **Time-windowed financial pull buckets** at 5,000+ students: full payment history is the dominant storage cost (~90 MB, §2.4). Do we add a rolling-window bucket predicate (e.g., last 18 months locally, older via online ledger) as an in-protocol evolution, and if so how do windows interact with `resetBuckets`/cursor semantics? | Storage on cheap Android devices; pull-page counts on 2G | Ship v1 unwindowed (fine to ~5k students); design the window as a scope-version-bumping bucket change |
| Q2 | **Offline student-photo capture** for admissions: currently online-only (no blobs in Dexie). Is a queued-upload photo (camera capture → blob in a dedicated store → background upload) worth the storage/eviction complexity, or is "add photo when online" acceptable for the admission desk? | Admission flow completeness offline | Online-only; admission record itself is fully offline-capable |
| Q3 | **iOS eviction risk for uninstalled usage:** do we *hard-require* installed-PWA mode for receptionist/admin roles on iOS (blocking offline features in plain Safari), or keep the current strong-nudge? | An evicted outbox is lost cash records; the nudge is dismissible | Strong nudge + red banner when `persist()` is denied and platform is iOS-Safari-uninstalled |
| Q4 | **Recovery-wrap custody:** the PIN-forgotten path (§10) has the server hold a wrap key per device. Confirm the owner accepts this (alternative — no recovery, forgotten PIN loses the unsynced queue — is strictly worse for cash, but custody should be an explicit sign-off) | Key-management accountability | Dual-wrap as specified |
| Q5 | **Fee-payment sync latency SLO:** payments bypass the 5 s debounce, but should the collect-fee screen *block* on a synchronous push attempt when online (guaranteed official number on the first printed slip), at the cost of a spinner on flaky links? | Front-desk print UX vs. number-on-first-print | Non-blocking: print provisional immediately, hot-swap to official on ack (§4.5) — consistent behavior on- and offline |
