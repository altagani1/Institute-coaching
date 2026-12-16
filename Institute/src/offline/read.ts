"use client";

import { useLiveQuery } from "dexie-react-hooks";
import {
  mirrorTable,
  type MirrorRow,
  type MirrorTableName,
  type OfflineDb,
} from "@/offline/db";

/**
 * Offline read path (sync-decision §2, 05 §5.1) — the pattern every
 * offline-capable screen standardizes on:
 *
 * **Dexie is the source of truth; reads are live queries; there are no query
 * keys and no invalidation.** A component passes a plain querier closure to
 * {@link useLiveData}; Dexie's `liveQuery` re-runs it whenever any table it
 * touched changes (including sync-pull upserts and optimistic enqueue
 * writes), so staleness logic simply does not exist. React Query is reserved
 * for online-only enrichments and NEVER wraps a Dexie read (05 §5.1,
 * rejected alternative).
 *
 * SSR safety: `useLiveQuery` never executes the querier during server
 * rendering (no synchronous subscription without `window`; effects don't run
 * on the server), so every hook here renders as `undefined` on the server
 * and hydrates with data on the client. Callers must treat `undefined` as
 * "loading", never as "empty".
 */

/**
 * The standard live read. `deps` must list every non-Dexie value the querier
 * closes over (ids, filters) — Dexie changes are tracked automatically.
 *
 * ```tsx
 * const students = useLiveData(
 *   () => db.students.where("status").equals("active").toArray(),
 *   [db.name],
 * );
 * ```
 */
export function useLiveData<T>(
  querier: () => Promise<T> | T,
  deps: readonly unknown[] = [],
): T | undefined {
  return useLiveQuery(querier, [...deps]);
}

/** {@link useLiveData} with a default while loading (and during SSR). */
export function useLiveDataWithDefault<T, TDefault>(
  querier: () => Promise<T> | T,
  deps: readonly unknown[],
  defaultResult: TDefault,
): T | TDefault {
  return useLiveQuery(querier, [...deps], defaultResult);
}

/** Live single-row lookup by primary key on any mirror table. */
export function useLiveRow(
  db: OfflineDb,
  table: MirrorTableName,
  id: string | undefined,
): MirrorRow | undefined {
  return useLiveData(
    () => (id === undefined ? undefined : mirrorTable(db, table).get(id)),
    [db.name, table, id],
  );
}

/* -------------------------------------------------------------------------- *
 * Per-record sync-status chip (05 §5.4)
 * -------------------------------------------------------------------------- */

export type RecordSyncStatus =
  | "synced"
  | "pending"
  | "parked"
  | "held"
  | "failed";

/**
 * Derive a record's sync status — no stored status field. Membership in
 * `outbox_dead`/`outbox` via the `*entityIds` multi-entry index, then the
 * mirror row's `status='held'` (G1) and `_pending` markers.
 */
export async function deriveRecordSyncStatus(
  db: OfflineDb,
  entityId: string,
  row?: MirrorRow,
): Promise<RecordSyncStatus> {
  const dead = await db.outbox_dead
    .where("entityIds")
    .equals(entityId)
    .count();
  if (dead > 0) return "failed";
  const queued = await db.outbox.where("entityIds").equals(entityId).toArray();
  if (queued.some((entry) => entry.status === "parked")) return "parked";
  if (queued.length > 0) return "pending";
  if (row !== undefined && row["status"] === "held") return "held";
  if (row?._pending === true) return "pending";
  return "synced";
}

/**
 * Live per-record chip for list rows and detail headers (payments,
 * attendance sheets, admissions, edits). Pass the mirror `row` when the
 * caller already holds it so `held`/`_pending` are reflected.
 */
export function useRecordSyncStatus(
  db: OfflineDb,
  entityId: string | undefined,
  row?: MirrorRow,
): RecordSyncStatus | undefined {
  return useLiveData(
    () =>
      entityId === undefined
        ? undefined
        : deriveRecordSyncStatus(db, entityId, row),
    [db.name, entityId, row?._pending, row?.["status"]],
  );
}
