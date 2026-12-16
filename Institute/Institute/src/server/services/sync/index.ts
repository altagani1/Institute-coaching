import "server-only";

/**
 * Sync engine barrel (server core of sync-decision §5). Route handlers under
 * `src/app/api/v1/sync/` import from here; the individual modules omit the
 * `server-only` poison pill so the vitest rigs (unit + testcontainers) can
 * exercise them directly — the barrel re-adds it for runtime imports.
 */

export {
  allocateRowVersion,
  allocateRowVersions,
  stampSyncColumns,
  syncCreateStamp,
  syncUpdateStamp,
  type SyncStamp,
} from "@/server/services/sync/stamp";
export { applyPush } from "@/server/services/sync/push";
export { pullChanges } from "@/server/services/sync/pull";
export { bootstrapTable } from "@/server/services/sync/bootstrap";
export { registerDevice } from "@/server/services/sync/device";
export { assertClientSchemaGate } from "@/server/services/sync/gate";
export { readControlBlock } from "@/server/services/sync/control";
export {
  registerRebaseHandler,
  resolveRebaseHandler,
  registeredMutationTypes,
  type RebaseHandler,
  type RebaseHandlerRegistration,
  type SyncApplyContext,
} from "@/server/services/sync/handlers/registry";
export {
  SYNC_TABLES,
  bucketTablesForRole,
  type SyncRole,
} from "@/server/services/sync/buckets";
