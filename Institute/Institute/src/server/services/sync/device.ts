import { randomInt } from "node:crypto";

import { env } from "@/lib/env";
import { AppError, forbiddenError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  DEVICE_CODE_PATTERN,
  SYNC_ERROR_CODES,
  SYNC_ERROR_HTTP_STATUS,
  type DeviceCode,
  type RegisterDeviceRequest,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { assertClientSchemaGate } from "@/server/services/sync/gate";

/**
 * Device registration + per-request device assertions (sync-decision §5/§7,
 * 05 §7). A device is one browser profile × one user; re-registration after
 * storage eviction mints a NEW row (old rows stay for the staleness
 * dashboard, revocable individually).
 */

/** RFC 4648 base32 alphabet — ratified by `DeviceCodeSchema`. */
const DEVICE_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DEVICE_CODE_LENGTH = 4;
/** 32^4 ≈ 1M codes per institute; collisions are retried, exhaustion is a bug. */
const DEVICE_CODE_ATTEMPTS = 32;

/** One random 4-char base32 device code (e.g. `K7QX`). */
export function randomDeviceCode(): DeviceCode {
  let code = "";
  for (let i = 0; i < DEVICE_CODE_LENGTH; i += 1) {
    code += DEVICE_CODE_ALPHABET[randomInt(DEVICE_CODE_ALPHABET.length)];
  }
  return code as DeviceCode;
}

/** Tenant context for a device-JWT request; rejects institute-less tokens. */
export function tenantContextFor(
  device: DeviceTokenContext,
  requestId: string,
): TenantContext {
  if (device.instituteId === null) {
    // super_admin tokens have no tenant — sync is a tenant surface.
    throw forbiddenError("Sync is only available to institute accounts.");
  }
  return {
    instituteId: device.instituteId,
    userId: device.userId,
    role: device.role,
    requestId,
  };
}

export interface SyncDeviceRow {
  id: string;
  deviceCode: string;
  lastMutationId: bigint;
}

/**
 * Load + assert the registered device for a sync request: the row must
 * exist, belong to the token's user (per-user outbox namespacing, §7), match
 * the token's `did` claim when bound, and not be revoked. Revocation returns
 * `401 SYNC_DEVICE_REVOKED` — the client's cue to purge local data.
 */
export async function loadSyncDevice(
  tx: TenantTransaction,
  requestDeviceId: string,
  token: DeviceTokenContext,
): Promise<SyncDeviceRow> {
  if (token.deviceId !== undefined && token.deviceId !== requestDeviceId) {
    throw new AppError(
      "AUTH_UNAUTHENTICATED",
      "Sync token is bound to a different device.",
      401,
    );
  }
  const row = await tx.syncDevice.findFirst({
    where: { id: requestDeviceId },
    select: {
      id: true,
      userId: true,
      deviceCode: true,
      lastMutationId: true,
      revokedAt: true,
    },
  });
  if (row === null || row.userId !== token.userId) {
    // Uniform — no oracle for "exists but not yours" vs "unknown".
    throw new AppError("AUTH_UNAUTHENTICATED", "Unknown sync device.", 401);
  }
  if (row.revokedAt !== null) {
    throw new AppError(
      SYNC_ERROR_CODES.DEVICE_REVOKED,
      "This device has been revoked — local offline data must be purged.",
      SYNC_ERROR_HTTP_STATUS.SYNC_DEVICE_REVOKED,
    );
  }
  return {
    id: row.id,
    deviceCode: row.deviceCode,
    lastMutationId: row.lastMutationId,
  };
}

/** Refresh fleet telemetry (`last_seen_at`, versions) — small separate write. */
export async function touchSyncDevice(
  ctx: TenantContext,
  deviceId: string,
  client: { schemaVersion: number; clientBuild: string },
): Promise<void> {
  await withTenantTransaction(ctx, (tx) =>
    tx.syncDevice.updateMany({
      where: { id: deviceId },
      data: {
        lastSeenAt: new Date(),
        clientSchemaVersion: client.schemaVersion,
        clientBuild: client.clientBuild,
      },
    }),
  );
}

/**
 * POST /api/v1/sync/register-device — mint `deviceId` (uuidv7) + a 4-char
 * base32 `deviceCode` unique per institute (prefixes provisional numbers and
 * HLCs, §6), ensure the caller's `sync_scope_versions` row exists, and return
 * the sync epoch + version gate so the client can initialize `sync_state`.
 */
export async function registerDevice(
  device: DeviceTokenContext,
  body: RegisterDeviceRequest,
  requestId: string,
): Promise<RegisterDeviceResponse> {
  assertClientSchemaGate(body.schemaVersion);
  const ctx = tenantContextFor(device, requestId);

  return withTenantTransaction(ctx, async (tx) => {
    const counter = await tx.instituteSyncCounter.findFirst({
      select: { epoch: true },
    });
    if (counter === null) {
      throw new AppError(
        "INT_SYNC_COUNTER_MISSING",
        "institute_sync_counters row missing — provisioning must create it.",
        500,
      );
    }

    // Allocate a code that is free among this institute's devices. The
    // partial-unique `uq_sync_devices_institute_id_device_code` backstops the
    // read-then-insert race; the outer registration retry covers it.
    let deviceCode: DeviceCode | undefined;
    for (let i = 0; i < DEVICE_CODE_ATTEMPTS && deviceCode === undefined; i += 1) {
      const candidate = randomDeviceCode();
      const taken = await tx.syncDevice.findFirst({
        where: { deviceCode: candidate },
        select: { id: true },
      });
      if (taken === null) deviceCode = candidate;
    }
    if (deviceCode === undefined || !DEVICE_CODE_PATTERN.test(deviceCode)) {
      throw new AppError(
        "INT_DEVICE_CODE_EXHAUSTED",
        "Could not allocate a unique device code.",
        500,
      );
    }

    const deviceId = newId();
    await tx.syncDevice.create({
      data: {
        id: deviceId,
        instituteId: ctx.instituteId,
        userId: device.userId,
        deviceCode,
        platform: body.platform,
        clientBuild: body.clientBuild,
        clientSchemaVersion: body.schemaVersion,
        lastSeenAt: new Date(),
      },
    });

    // Scope version rows are created lazily at first registration.
    const scope = await tx.syncScopeVersion.upsert({
      where: { userId: device.userId },
      create: { userId: device.userId, scopeVersion: 1 },
      update: {},
      select: { scopeVersion: true },
    });

    await writeAudit(tx, ctx, {
      action: "sync.device.registered",
      entityType: "sync_device",
      entityId: deviceId,
      after: {
        deviceCode,
        platform: body.platform,
        clientBuild: body.clientBuild,
        schemaVersion: body.schemaVersion,
        // sync_devices has no name column; the label lives here for forensics.
        ...(body.deviceName !== undefined ? { deviceName: body.deviceName } : {}),
      },
      source: "online",
    });

    return {
      deviceId,
      deviceCode,
      scopeVersion: scope.scopeVersion,
      epoch: counter.epoch,
      minSchemaVersion: env.MIN_CLIENT_SCHEMA,
    };
  });
}
