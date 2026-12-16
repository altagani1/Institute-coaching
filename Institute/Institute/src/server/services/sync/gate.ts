import { env } from "@/lib/env";
import { AppError } from "@/lib/errors";
import {
  SYNC_ERROR_CODES,
  SYNC_ERROR_HTTP_STATUS,
  type UpgradeRequiredDetails,
} from "@/lib/sync-protocol";

/**
 * The 426 version gate (sync-decision §8, 05 §6.2). Every sync request
 * carries `schemaVersion` (= the client's `LOCAL_SCHEMA_VERSION`); below
 * `MIN_CLIENT_SCHEMA` the server refuses with `426 SYNC_UPGRADE_REQUIRED`
 * and the protocol details body — the client freezes NEW writes (outbox
 * intact), forces the SW update cycle, migrates Dexie, then pushes.
 *
 * `MIN_CLIENT_SCHEMA` may be raised only after ≥ 14 days and fleet
 * confirmation via `sync_devices.client_schema_version` (§8 runbook).
 */

/** Pure form (unit-testable): throw the protocol 426 when below `min`. */
export function assertClientSchema(
  schemaVersion: number,
  minSchemaVersion: number,
  minClientBuild?: string,
): void {
  if (schemaVersion >= minSchemaVersion) return;
  const details: UpgradeRequiredDetails = {
    minSchemaVersion,
    ...(minClientBuild !== undefined && minClientBuild !== "0"
      ? { minClientBuild }
      : {}),
  };
  throw new AppError(
    SYNC_ERROR_CODES.UPGRADE_REQUIRED,
    "This app version is too old to sync — update the app, then your queued " +
      "work will push.",
    SYNC_ERROR_HTTP_STATUS.SYNC_UPGRADE_REQUIRED,
    { details },
  );
}

/** Env-bound form used by every sync route/service entry point. */
export function assertClientSchemaGate(schemaVersion: number): void {
  assertClientSchema(schemaVersion, env.MIN_CLIENT_SCHEMA, env.MIN_CLIENT_BUILD);
}
