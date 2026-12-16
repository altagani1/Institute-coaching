# Stage C verification — walking skeleton + merge property suites

**Date:** 2026-07-26 · **Scope:** roadmap step 30 (walking skeleton) and step 37 (property suites, partial) · **Spec:** `context/sync-decision.md` (binding), `05-offline-pwa.md` §9 (testing table)

## What the walking skeleton proves

`src/test/integration/walking-skeleton.itest.ts` (13 ordered tests, testcontainers Postgres, committed migrations, `app_runtime` role → RLS live) drives the `classes` entity end-to-end across **two simulated devices**. Each device is the **real client core** — Dexie on fake-indexeddb, `enqueueMutation` → outbox → `takePushBatch` → `toWireMutation` — pushed through the **real server stack** (`applyPush` → handler registry → `master.create`/`master.update` rebase handlers) and pulled back (`bootstrapTable`/`pullChanges` → verbatim mirror upsert + cursor in one Dexie tx). Only HTTP is elided; every byte that would cross the wire parses through `src/lib/sync-protocol.ts` schemas.

| Scenario | Guarantee pinned (spec §) |
|---|---|
| Register → bootstrap → capture offline → push | Client capture shape is exactly what the server rebase handlers parse; optimistic `_pending` rows render before any network (05 §5.3) |
| Push of class `11th` + section `A` | Gap-free commit-ordered `row_version`s (998, 999) from `institute_sync_counters`; `field_hlc` seeded; every applied mutation audited `source:'sync'` (§3.1, §5) |
| Own-write pull | Canonical row replaces the optimistic row; `_pending`/`_hlc` gone; cursor persists atomically with the page (§5) |
| Device B pulls from 0 | Cross-device replication of A's writes plus background fixtures |
| Concurrent rename — B (later HLC) pushes **first**, A (earlier HLC) pushes **after** | Final value decided by **field-level HLC LWW, not arrival order**; A's ack is still `applied` with `conflicts[]`; loser archived to `sync_conflicts` with device/mutation attribution (§6 M, 05 §4.2) |
| Both devices pull | Mirrors converge byte-identically on the winner |
| Duplicate re-push of A's batches | `(deviceId, mutationId)` idempotency returns the **stored results verbatim** (`skipped`, same `rowVersions`, same `conflicts`); nothing re-applies (§5, §9) |
| Push with `mutationId` 10 at watermark 3 | `409 SYNC_SEQUENCE_GAP { expected: 4 }` (§5) |
| Unknown-type poison mutation | `rejected: SYNC_SUPERSEDED` + server dead letter with `parked_entity_ids`; the **next** mutation still applies — watermark advances, the queue never wedges (§5, §9) |
| Teacher-role pull | Role buckets are server-computed: classes/sections/subjects arrive, **no fee tables** despite fee rows existing (§5 scope table) |
| Envelope `schemaVersion` below `MIN_CLIENT_SCHEMA` | `426 SYNC_UPGRADE_REQUIRED { minSchemaVersion }` (§8) |

## Product bug found and fixed by the skeleton

**Client/server `master.create` wire-shape mismatch.** The client registry
(`src/offline/mutation-registry.ts`) captured args as `{ table, row }` while
the server handler (`src/server/services/sync/handlers/master-create.ts`) and
its integration suite parse `{ table, id, data }`. Every client-captured
`master.create` would have dead-lettered as `VAL_INVALID_INPUT` on its first
real push. Fixed by aligning the **client** to the server's shape (top-level
`id` parallels `master.update`; the `data` bag stays exactly the
server-whitelisted field set): `MasterCreateArgsSchema` and
`applyMasterCreate` in `mutation-registry.ts`, plus the shape's occurrences in
`outbox.test.ts`, `mutation-registry.test.ts`, `sync-client.test.ts`. No
server code changed. This class of drift is exactly what the skeleton exists
to catch — unit suites on both sides were green while the product was broken.

## Merge property suites

`src/offline/merge.property.test.ts` (fast-check, fixed default seed in CI runs; 6 tests, ~150 ms):

- **(a) Field-LWW convergence — 300 runs ×2 properties.** Generated histories of 2–8 devices, each concurrently editing 1–4 fields of the same base row, folded through a faithful reduction of `masterUpdateHandler`'s bookkeeping over the **real** `planFieldMerge`. Invariants: any two push orders converge on identical `{values, field_hlc, row_hlc}` (row `version` is an edit counter and legitimately order-dependent); per field the winner is the HLC-maximal writer (oracle check); replaying the whole history after it applied is a complete no-op. A companion example pins the **documented non-convergence** of the whole-row fallback for tables without `field_hlc` (`academic_sessions`) so the degradation reads as a decision, not a bug.
- **(b) HLC clamp one-sidedness — 500 runs ×2 properties.** Past-dated captures pass through verbatim (the 13-day-offline case §6 protects); only future skew is capped at `serverNow + 5 min`; logical counter and device identity always survive; clamp is idempotent and never advances a clock; clamping never reorders two in-window captures.
- **(c) Outbox `mutationId` gap-freedom — 25 async runs.** Generated mixes of sequential, `Promise.all`-interleaved and **aborting** enqueues (optimistic write throws → transaction aborts) over fake-indexeddb yield exactly `1..N` — the IndexedDB key generator rolls back on abort — with per-device HLCs strictly monotone in capture order. The server FIFO watermark protocol is built on this property.

These complement (not duplicate) the two-edit/single-field properties already in `handlers/master-update.test.ts`.

## Known seams deliberately left for later stages

- **Crypto at rest**: `encryptSensitive`/`decryptSensitive` in `session-cache.ts` are identity passthroughs (TODO, roadmap 47) — the PIN/KEK dual-wrap of 05 §10 is not built; no encrypted field exists in Stage C's synced surface.
- **SW + 426 UX (Stage H)**: the persisted 426 gate freezes writes and blocks the engine today; the "force SW update cycle → reload → migrate → push" flow needs the Serwist worker. `disable-offline` currently pauses loops but cannot unregister a SW that doesn't exist yet.
- **Payment flush hook (Stage E)**: `flushNow()`/debounce-bypass for `fees.recordPayment` and the `effects.receiptNo` ack-applier seam are live and tested with a synthetic registration, but no real fees module registers them until Stage E.
- **`revalidateTag` after push commit** (03 §4.2): deferred until Stage D registers cached tags; the seam is the push route handler.
- **Up-converter chains** (`upconvert/`): only generation 1 exists; the `SYNC_SUPERSEDED` quarantine path is tested, conversion itself has nothing to convert yet.
- **Held payments (G1), attendance union-merge (S)**: category-F/S handlers are Stage D/E modules; the skeleton pins the M-category chassis they plug into.
- **E2E/SW/chaos layers of 05 §9**: Playwright two-context walkthroughs land with Stage H alongside the real service worker.
