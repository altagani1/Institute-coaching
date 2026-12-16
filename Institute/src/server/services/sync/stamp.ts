import { AppError } from "@/lib/errors";
import { encodeHlc, type Hlc } from "@/lib/hlc";

/**
 * `row_version` allocation + sync-column stamping — THE WRITE-PATH PRIMITIVE
 * for the whole codebase (sync-decision §3.1).
 *
 * ## Contract (binding on every later stage)
 *
 * EVERY write to a synced table (categories F/M/S/R — anything carrying
 * `row_version`/`hlc`) MUST, inside the same transaction as the domain write:
 *
 *   1. call {@link allocateRowVersions}`(tx, instituteId, n)` for the `n` rows
 *      it touches, and
 *   2. stamp each row with one allocated value via {@link stampSyncColumns}
 *      (or spread {@link syncCreateStamp}/{@link syncUpdateStamp} into the
 *      Prisma `data`).
 *
 * Online Server Actions and sync rebase handlers funnel through the same
 * services layer, so *every* write bumps the counter — that is what makes
 * `row_version` a complete, commit-ordered, gap-free pull cursor. A write
 * that skips allocation is INVISIBLE to offline devices forever: the pull
 * query is `WHERE institute_id = ? AND row_version > cursor`, and a stale
 * `row_version` is by definition behind every synced cursor.
 *
 * The allocator is a single `UPDATE … RETURNING` on the tenant's
 * `institute_sync_counters` row: the row lock serializes writers per
 * institute, so assigned ranges are gap-free and commit-ordered by
 * construction — no CDC, no advisory-lock hashing (sync-decision §3.1; the
 * 50k-student escape hatch is per-table-group counter sharding, an
 * in-protocol evolution).
 */

/**
 * Minimal structural transaction: satisfied by `TenantTransaction` (rls.ts)
 * and the base `Prisma.TransactionClient` alike. Kept structural so this
 * module needs no client import and stays unit-testable.
 */
export interface RowVersionAllocatorTx {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
}

/**
 * Allocate `n` consecutive `row_version` values for `instituteId` inside the
 * caller's transaction. Returns the values in ascending order; assign one per
 * touched row. The counter row lock is held until the transaction commits,
 * so concurrent writers observe strictly disjoint, commit-ordered ranges.
 *
 * Runs under RLS: inside `withTenantTransaction` the `app.institute_id` GUC
 * is set, so the tenant's counter row is visible/updatable and every other
 * tenant's is not.
 */
export async function allocateRowVersions(
  tx: RowVersionAllocatorTx,
  instituteId: string,
  n: number,
): Promise<bigint[]> {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`allocateRowVersions: n must be >= 1, got ${n}`);
  }
  const rows = await tx.$queryRaw<{ last_version: bigint }[]>`
    UPDATE institute_sync_counters
       SET last_version = last_version + ${n}
     WHERE institute_id = ${instituteId}::uuid
    RETURNING last_version`;
  const last = rows[0]?.last_version;
  if (last === undefined) {
    throw new AppError(
      "INT_SYNC_COUNTER_MISSING",
      `institute_sync_counters row missing for institute ${instituteId} — ` +
        "provisioning must create it (02 §17.2).",
      500,
    );
  }
  const first = last - BigInt(n - 1);
  return Array.from({ length: n }, (_, i) => first + BigInt(i));
}

/** Single-row convenience over {@link allocateRowVersions}. */
export async function allocateRowVersion(
  tx: RowVersionAllocatorTx,
  instituteId: string,
): Promise<bigint> {
  const [value] = await allocateRowVersions(tx, instituteId, 1);
  if (value === undefined) {
    throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version allocation returned nothing.", 500);
  }
  return value;
}

/** One allocated cursor value + the write's HLC + acting user. */
export interface SyncStamp {
  /** One value from {@link allocateRowVersions} — never reused across rows. */
  rowVersion: bigint;
  /** Clamped HLC of the write (server HLC for online writes, 02 §0). */
  hlc: Hlc;
  /** Acting user id — lands in `created_by`/`updated_by`. */
  actor?: string;
}

/**
 * Sync columns for a row INSERT: `version` starts at 1, `row_version` and
 * `hlc` from the stamp, `created_by`/`updated_by` from the actor. Spread into
 * Prisma `create` data AFTER the domain fields.
 */
export function syncCreateStamp(stamp: SyncStamp): Record<string, unknown> {
  return {
    version: 1,
    rowVersion: stamp.rowVersion,
    hlc: encodeHlc(stamp.hlc),
    ...(stamp.actor !== undefined
      ? { createdBy: stamp.actor, updatedBy: stamp.actor }
      : {}),
  };
}

/**
 * Sync columns for a row UPDATE: `version` increments (ADR-6 edit counter),
 * `row_version` moves to the freshly allocated cursor value, `hlc` records
 * the last write. Spread into Prisma `update` data AFTER the domain fields.
 */
export function syncUpdateStamp(stamp: SyncStamp): Record<string, unknown> {
  return {
    version: { increment: 1 },
    rowVersion: stamp.rowVersion,
    hlc: encodeHlc(stamp.hlc),
    ...(stamp.actor !== undefined ? { updatedBy: stamp.actor } : {}),
  };
}

/**
 * Convenience form of the task-facing helper: merge domain fields + sync
 * stamp into one Prisma `data` object. `mode: 'create'` uses
 * {@link syncCreateStamp}, `mode: 'update'` {@link syncUpdateStamp}.
 */
export function stampSyncColumns<T extends Record<string, unknown>>(
  row: T,
  stamp: SyncStamp,
  mode: "create" | "update",
): T & Record<string, unknown> {
  const stamped = mode === "create" ? syncCreateStamp(stamp) : syncUpdateStamp(stamp);
  return { ...row, ...stamped };
}
