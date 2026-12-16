import { AppError } from "@/lib/errors";
import {
  PULL_PAGE_LIMIT,
  toRowVersionString,
  type PullRequest,
  type PullResponse,
  type SyncRow,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import {
  asSyncRole,
  resolveScopeContext,
  scopeWhereFor,
  bucketTablesForRole,
  SYNC_TABLES,
  type ScopeContext,
  type SyncRole,
  type SyncTableConfig,
} from "@/server/services/sync/buckets";
import { readControlBlock } from "@/server/services/sync/control";
import {
  loadSyncDevice,
  tenantContextFor,
  touchSyncDevice,
} from "@/server/services/sync/device";
import { assertClientSchemaGate } from "@/server/services/sync/gate";
import { serializeSyncRow } from "@/server/services/sync/serialize";

/**
 * Delta pull (sync-decision §5): one GLOBAL row_version stream across the
 * caller's role buckets. `row_version` values come from ONE per-institute
 * counter, so they are unique across tables; the page is the first `limit`
 * scoped rows with `row_version > cursor` ordered by `row_version`,
 * regardless of table. The new cursor is the last row's `row_version` —
 * every scoped row `≤ cursor` is guaranteed delivered, which is exactly the
 * crash-safe property the client's one-transaction page+cursor commit needs.
 *
 * Per bucket the query is the spec's
 * `WHERE institute_id = $1 AND row_version > $cursor AND <bucket predicate>
 * ORDER BY row_version LIMIT n` (tenant client injects the institute
 * filter; `idx_<table>_institute_id_row_version` carries it). Each table
 * fetches up to `limit + 1` candidates — if the merged candidate set exceeds
 * `limit`, `hasMore` is true and the client pulls again.
 *
 * Tombstones: SOFT tables are read with the `deletedAt: {}` escape hatch so
 * deleted rows ship as full row images carrying `deleted_at` (there is no
 * delete op). Tables without SOFT (attendance, cash facts) have no
 * tombstones by design.
 *
 * Reset signals: client `scopeVersion` behind `sync_scope_versions` →
 * `resetBuckets` lists the role's full bucket set (safe superset — the old
 * scope is unknown); client `epoch` behind `institute_sync_counters.epoch`
 * (tombstone compaction / operator reset) → same list, and the client must
 * drop EVERYTHING and re-bootstrap. No deltas are returned alongside a reset.
 */

interface Candidate {
  config: SyncTableConfig;
  row: Record<string, unknown>;
  rowVersion: bigint;
}

/** Structural findMany delegate for dynamic per-table reads. */
interface PullDelegate {
  findMany(args: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

function pullDelegate(tx: TenantTransaction, config: SyncTableConfig): PullDelegate {
  const delegate = (tx as unknown as Record<string, PullDelegate | undefined>)[
    config.delegate
  ];
  if (delegate === undefined) {
    throw new AppError(
      "INT_SYNC_DELEGATE_MISSING",
      `Prisma delegate '${config.delegate}' not found for '${config.table}'.`,
      500,
    );
  }
  return delegate;
}

async function collectCandidates(
  tx: TenantTransaction,
  role: SyncRole,
  scopeCtx: ScopeContext,
  cursor: bigint,
  limit: number,
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  for (const config of SYNC_TABLES) {
    const scopeWhere = scopeWhereFor(config, role, scopeCtx);
    if (scopeWhere === null) continue;
    const rows = await pullDelegate(tx, config).findMany({
      where: {
        ...scopeWhere,
        rowVersion: { gt: cursor },
        // Escape hatch (tenant.ts): include tombstones on SOFT tables.
        ...(config.softDelete ? { deletedAt: {} } : {}),
      },
      orderBy: { rowVersion: "asc" },
      take: limit + 1,
    });
    for (const row of rows) {
      candidates.push({ config, row, rowVersion: row["rowVersion"] as bigint });
    }
  }
  candidates.sort((a, b) =>
    a.rowVersion < b.rowVersion ? -1 : a.rowVersion > b.rowVersion ? 1 : 0,
  );
  return candidates;
}

export async function pullChanges(
  device: DeviceTokenContext,
  body: PullRequest,
  requestId: string,
): Promise<PullResponse> {
  assertClientSchemaGate(body.schemaVersion);
  const ctx = tenantContextFor(device, requestId);
  const role = asSyncRole(device.role);
  const limit = Math.min(body.limit ?? PULL_PAGE_LIMIT, PULL_PAGE_LIMIT);

  const result = await withTenantTransaction(ctx, async (tx) => {
    const deviceRow = await loadSyncDevice(tx, body.deviceId, device);

    const counter = await tx.instituteSyncCounter.findFirst({
      select: { epoch: true },
    });
    if (counter === null) {
      throw new AppError(
        "INT_SYNC_COUNTER_MISSING",
        "institute_sync_counters row missing for this institute.",
        500,
      );
    }
    const scopeRow = await tx.syncScopeVersion.findUnique({
      where: { userId: device.userId },
      select: { scopeVersion: true },
    });
    const scopeVersion = scopeRow?.scopeVersion ?? 1;

    const base = {
      scopeVersion,
      epoch: counter.epoch,
      lastMutationId: Number(deviceRow.lastMutationId),
    };

    if (body.epoch < counter.epoch || body.scopeVersion < scopeVersion) {
      return {
        ...base,
        cursor: body.cursor,
        hasMore: false,
        resetBuckets: bucketTablesForRole(role),
        changes: {},
      };
    }

    const scopeCtx = await resolveScopeContext(
      tx,
      role,
      ctx.instituteId,
      device.userId,
    );
    const cursor = BigInt(body.cursor);
    const candidates = await collectCandidates(tx, role, scopeCtx, cursor, limit);
    const page = candidates.slice(0, limit);
    const hasMore = candidates.length > limit;

    const changes: Record<string, SyncRow[]> = {};
    for (const candidate of page) {
      (changes[candidate.config.table] ??= []).push(
        serializeSyncRow(candidate.config.model, candidate.row),
      );
    }
    const last = page[page.length - 1];
    return {
      ...base,
      cursor:
        last === undefined ? body.cursor : toRowVersionString(last.rowVersion),
      hasMore,
      resetBuckets: [],
      changes,
    };
  });

  // Fleet telemetry is a separate tiny write — pull reads stay read-only.
  await touchSyncDevice(ctx, body.deviceId, {
    schemaVersion: body.schemaVersion,
    clientBuild: body.clientBuild,
  });

  return {
    ...result,
    serverTime: new Date().toISOString(),
    control: await readControlBlock(ctx.instituteId),
  };
}
