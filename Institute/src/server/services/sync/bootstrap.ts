import { AppError, forbiddenError } from "@/lib/errors";
import {
  PULL_PAGE_LIMIT,
  toRowVersionString,
  type BootstrapRequest,
  type BootstrapResponse,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { withTenantTransaction } from "@/server/db/rls";
import {
  asSyncRole,
  resolveScopeContext,
  scopeWhereFor,
  syncTableConfig,
} from "@/server/services/sync/buckets";
import { loadSyncDevice, tenantContextFor } from "@/server/services/sync/device";
import { assertClientSchemaGate } from "@/server/services/sync/gate";
import { serializeSyncRow } from "@/server/services/sync/serialize";

/**
 * Chunked per-table snapshot (sync-decision §5, graft G3): first login,
 * epoch bump, scope reset. Buckets are role-computed server-side; a table
 * outside the caller's bucket is a deterministic 403.
 *
 * `startCursor` is `institute_sync_counters.last_version` read BEFORE the
 * page rows in the same transaction: any row that changes mid-bootstrap gets
 * a NEWER `row_version` and is re-delivered by the first delta pull from
 * `min(startCursor over all pages)` — rows the snapshot missed because they
 * moved past the page window are repaired the same way. Tombstones are
 * skipped (soft-delete read default): a bootstrapping client has nothing to
 * delete.
 *
 * Paging is offset-based over `ORDER BY row_version` — stable enough at
 * academy scale because the delta pull repairs any mid-snapshot movement.
 */

interface BootstrapDelegate {
  findMany(args: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

export async function bootstrapTable(
  device: DeviceTokenContext,
  body: BootstrapRequest,
  requestId: string,
): Promise<BootstrapResponse> {
  assertClientSchemaGate(body.schemaVersion);
  const ctx = tenantContextFor(device, requestId);
  const role = asSyncRole(device.role);

  const config = syncTableConfig(body.table);
  if (config === undefined) {
    throw new AppError(
      "VAL_UNKNOWN_SYNC_TABLE",
      `'${body.table}' is not a synced table.`,
      400,
    );
  }

  const result = await withTenantTransaction(ctx, async (tx) => {
    await loadSyncDevice(tx, body.deviceId, device);

    const counter = await tx.instituteSyncCounter.findFirst({
      select: { lastVersion: true, epoch: true },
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

    const scopeCtx = await resolveScopeContext(
      tx,
      role,
      ctx.instituteId,
      device.userId,
    );
    const scopeWhere = scopeWhereFor(config, role, scopeCtx);
    if (scopeWhere === null) {
      throw forbiddenError(
        `'${body.table}' is not in your role's sync bucket.`,
      );
    }

    const delegate = (
      tx as unknown as Record<string, BootstrapDelegate | undefined>
    )[config.delegate];
    if (delegate === undefined) {
      throw new AppError(
        "INT_SYNC_DELEGATE_MISSING",
        `Prisma delegate '${config.delegate}' not found for '${config.table}'.`,
        500,
      );
    }

    // Soft-delete read default applies: live rows only.
    const rows = await delegate.findMany({
      where: scopeWhere,
      orderBy: { rowVersion: "asc" },
      skip: body.page * PULL_PAGE_LIMIT,
      take: PULL_PAGE_LIMIT + 1,
    });

    return {
      table: config.table,
      page: body.page,
      rows: rows
        .slice(0, PULL_PAGE_LIMIT)
        .map((row) => serializeSyncRow(config.model, row)),
      hasMore: rows.length > PULL_PAGE_LIMIT,
      startCursor: toRowVersionString(counter.lastVersion),
      scopeVersion: scopeRow?.scopeVersion ?? 1,
      epoch: counter.epoch,
    };
  });

  return { ...result, serverTime: new Date().toISOString() };
}
