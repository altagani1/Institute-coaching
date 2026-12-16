import { Prisma } from "@prisma/client";

import { env } from "@/lib/env";
import { AppError, isRetryableCode } from "@/lib/errors";
import { clampHlc, decodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  MAX_CLOCK_SKEW_MS,
  PushResultSchema,
  SYNC_ERROR_CODES,
  SYNC_ERROR_HTTP_STATUS,
  type OutboxMutation,
  type PushRequest,
  type PushResponse,
  type PushResult,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import {
  withSerializableTenantTransaction,
  withTenantTransaction,
  type TenantTransaction,
} from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { readControlBlock } from "@/server/services/sync/control";
import {
  loadSyncDevice,
  tenantContextFor,
  touchSyncDevice,
} from "@/server/services/sync/device";
import { assertClientSchemaGate } from "@/server/services/sync/gate";
import {
  resolveRebaseHandler,
  type SyncApplyContext,
} from "@/server/services/sync/handlers";
import { withDeviceLock } from "@/server/services/sync/lock";

/**
 * Push core (sync-decision §5/§9): strict per-device FIFO apply with
 * `(deviceId, mutationId)` idempotency, one transaction per mutation, and
 * the poison policy that keeps the queue un-wedgeable.
 *
 * - **FIFO watermark**: `sync_devices.last_mutation_id`. `id ≤ watermark` →
 *   the STORED result verbatim (a retried payment returns the same receipt
 *   number; originally-`applied` results come back as `skipped`).
 *   `id > watermark + 1` → transport-level `409 SYNC_SEQUENCE_GAP
 *   { expected }`; results already produced in this batch are persisted, so
 *   the client's resend from `expected` replays them as `skipped`.
 * - **Per-mutation transaction**: handler → `sync_mutations` insert →
 *   watermark bump commit atomically; money handlers escalate to
 *   SERIALIZABLE via their registration.
 * - **Clock skew** (§9): an HLC physical component more than 24 h in the
 *   SERVER'S future is a broken device clock → terminal `SYNC_CLOCK_SKEW`
 *   dead letter ("fix device clock"). Past-dated HLCs are legitimate offline
 *   captures (up to the 14-day window and beyond) and pass through; future
 *   skew inside the window is clamped to `serverNow + 5 min` before any LWW
 *   comparison.
 * - **Poison policy** (§9): a deterministic rejection (VAL_*, PERM_*, domain
 *   codes, terminal SYNC_*) records the `rejected` result, dead-letters the
 *   full payload (`sync_dead_letters`, `parked_entity_ids` = the mutation's
 *   `entityIds`) and ADVANCES the watermark. Later mutations from the same
 *   device touching any parked entity id are dead-lettered as `SYNC_PARKED`
 *   until the blocking letter is replayed/discarded — the per-entity poison
 *   chain (C §7), mirrored client-side from the same `entityIds`. Transient
 *   failures (INT_*, RATE_*, serialization exhaustion) abort the batch
 *   WITHOUT advancing; the client backs off and resends.
 * - **Concurrency**: `withDeviceLock` serializes pushes per device (Upstash
 *   lock or pg advisory fallback); the `sync_mutations` primary key is the
 *   hard backstop.
 */

/**
 * SYNC_* codes that are TERMINAL despite the retryable prefix
 * (`isRetryableCode` treats SYNC_* as transient for transport errors; these
 * three can never succeed on retry — see sync-protocol JSDoc).
 */
const TERMINAL_SYNC_CODES: ReadonlySet<string> = new Set([
  SYNC_ERROR_CODES.CLOCK_SKEW,
  SYNC_ERROR_CODES.SUPERSEDED,
  "SYNC_PARKED",
]);

function isDeterministicRejection(error: unknown): error is AppError {
  if (!(error instanceof AppError)) return false;
  if (TERMINAL_SYNC_CODES.has(error.code)) return true;
  return !isRetryableCode(error.code);
}

/** `sync_mutations` PK race (lock expiry edge) → transient, client retries. */
function isIdempotencyRace(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function rejectedResult(mutation: OutboxMutation, error: AppError): PushResult {
  return {
    mutationId: mutation.mutationId,
    status: "rejected",
    error: {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
}

/** Stored result → wire result: an originally-applied replay is `skipped`. */
function replayedResult(
  mutation: OutboxMutation,
  stored: { status: string; result: Prisma.JsonValue | null },
): PushResult {
  const parsed = PushResultSchema.safeParse(stored.result);
  if (parsed.success) {
    if (parsed.data.status === "applied") {
      return {
        mutationId: parsed.data.mutationId,
        status: "skipped",
        ...(parsed.data.effects !== undefined
          ? { effects: parsed.data.effects }
          : {}),
        ...(parsed.data.conflicts !== undefined
          ? { conflicts: parsed.data.conflicts }
          : {}),
      };
    }
    return parsed.data;
  }
  // Ledger rows always carry a result; tolerate legacy/foreign shapes.
  return { mutationId: mutation.mutationId, status: "skipped" };
}

async function recordOutcome(
  tx: TenantTransaction,
  instituteId: string,
  deviceId: string,
  mutation: OutboxMutation,
  result: PushResult,
): Promise<void> {
  await tx.syncMutation.create({
    data: {
      instituteId,
      deviceId,
      mutationId: BigInt(mutation.mutationId),
      type: mutation.type,
      opSchema: mutation.opSchema,
      args: mutation.args as Prisma.InputJsonValue,
      hlc: mutation.hlc,
      status: result.status,
      result: result as unknown as Prisma.InputJsonValue,
    },
  });
  await tx.syncDevice.updateMany({
    where: { id: deviceId },
    data: { lastMutationId: BigInt(mutation.mutationId) },
  });
}

/** Park guard: any unresolved dead letter of this device sharing an entity id. */
async function findBlockingDeadLetter(
  tx: TenantTransaction,
  deviceId: string,
  entityIds: readonly string[],
): Promise<string | null> {
  const blocking = await tx.syncDeadLetter.findFirst({
    where: {
      deviceId,
      replayedAt: null,
      parkedEntityIds: { hasSome: [...entityIds] },
    },
    select: { id: true },
  });
  return blocking?.id ?? null;
}

async function applyOne(
  ctx: TenantContext,
  device: DeviceTokenContext,
  deviceRow: { id: string; deviceCode: string },
  mutation: OutboxMutation,
): Promise<PushResult> {
  const serverNow = new Date();
  const hlc = decodeHlc(mutation.hlc);

  const runMutation = async (): Promise<PushResult> => {
    // Terminal pre-checks raise AppErrors that the caller records as
    // rejected dead letters — thrown here so both paths share one shape.
    const attempt = async (tx: TenantTransaction): Promise<PushResult> => {
      const parkedBy = await findBlockingDeadLetter(
        tx,
        deviceRow.id,
        mutation.entityIds,
      );
      if (parkedBy !== null) {
        throw new AppError(
          "SYNC_PARKED",
          "A previous failed mutation touching the same entities is " +
            "quarantined — resolve/replay the dead letter first.",
          409,
          { details: { deadLetterId: parkedBy } },
        );
      }

      if (hlc.physical - serverNow.getTime() > MAX_CLOCK_SKEW_MS) {
        throw new AppError(
          SYNC_ERROR_CODES.CLOCK_SKEW,
          "Device clock is more than 24 hours ahead — fix the device clock " +
            "and re-enter this record.",
          400,
        );
      }

      const registration = resolveRebaseHandler(mutation.type);
      if (registration === undefined) {
        throw new AppError(
          SYNC_ERROR_CODES.SUPERSEDED,
          `No rebase handler for mutation type '${mutation.type}'.`,
          422,
        );
      }
      if (!registration.opSchemas.includes(mutation.opSchema)) {
        // §8/G2: older generations are up-converted before this check once
        // upconvert/ chains exist; outside every supported generation the
        // payload quarantines with SYNC_SUPERSEDED (preserved for replay).
        throw new AppError(
          SYNC_ERROR_CODES.SUPERSEDED,
          `opSchema ${mutation.opSchema} of '${mutation.type}' is no longer ` +
            "supported.",
          422,
        );
      }

      const applyCtx: SyncApplyContext = {
        tenant: ctx,
        device,
        deviceId: deviceRow.id,
        deviceCode: deviceRow.deviceCode,
        clampedHlc: clampHlc(hlc, serverNow.getTime()),
        serverNow,
      };
      const result = await registration.handler(tx, applyCtx, mutation);
      await recordOutcome(tx, ctx.instituteId, deviceRow.id, mutation, result);
      return result;
    };

    const registration = resolveRebaseHandler(mutation.type);
    return registration?.serializable === true
      ? withSerializableTenantTransaction(ctx, attempt)
      : withTenantTransaction(ctx, attempt);
  };

  try {
    return await runMutation();
  } catch (error) {
    if (isIdempotencyRace(error)) {
      throw new AppError(
        "INT_SYNC_MUTATION_RACE",
        "Concurrent push detected for this device — retry shortly.",
        503,
        { cause: error },
      );
    }
    if (!isDeterministicRejection(error)) throw error;

    // Deterministic reject: dead-letter + watermark advance in a fresh
    // transaction (the handler's transaction rolled back).
    const result = rejectedResult(mutation, error);
    await withTenantTransaction(ctx, async (tx) => {
      await recordOutcome(tx, ctx.instituteId, deviceRow.id, mutation, result);
      await tx.syncDeadLetter.create({
        data: {
          id: newId(),
          instituteId: ctx.instituteId,
          deviceId: deviceRow.id,
          mutation: mutation as unknown as Prisma.InputJsonValue,
          errorCode: error.code,
          parkedEntityIds: [...mutation.entityIds],
        },
      });
    });
    return result;
  }
}

export async function applyPush(
  device: DeviceTokenContext,
  body: PushRequest,
  requestId: string,
): Promise<PushResponse> {
  assertClientSchemaGate(body.schemaVersion);
  const ctx = tenantContextFor(device, requestId);

  const results = await withDeviceLock(body.deviceId, async () => {
    const deviceRow = await withTenantTransaction(ctx, (tx) =>
      loadSyncDevice(tx, body.deviceId, device),
    );

    let watermark = deviceRow.lastMutationId;
    const outcomes: PushResult[] = [];

    for (const mutation of body.mutations) {
      const id = BigInt(mutation.mutationId);

      if (id <= watermark) {
        // Idempotent replay: the stored result, verbatim (§5).
        const stored = await withTenantTransaction(ctx, (tx) =>
          tx.syncMutation.findUnique({
            where: {
              deviceId_mutationId: {
                deviceId: deviceRow.id,
                mutationId: id,
              },
            },
            select: { status: true, result: true },
          }),
        );
        outcomes.push(
          stored === null
            ? { mutationId: mutation.mutationId, status: "skipped" }
            : replayedResult(mutation, stored),
        );
        continue;
      }

      if (id > watermark + 1n) {
        // Sequence gap: the client lost our acks — resend from `expected`.
        // Results already produced in this batch are persisted and will
        // replay as `skipped`.
        throw new AppError(
          SYNC_ERROR_CODES.SEQUENCE_GAP,
          "Mutation sequence gap — resend from the expected id.",
          SYNC_ERROR_HTTP_STATUS.SYNC_SEQUENCE_GAP,
          { details: { expected: Number(watermark + 1n) } },
        );
      }

      outcomes.push(await applyOne(ctx, device, deviceRow, mutation));
      watermark = id;
    }

    return { outcomes, watermark };
  });

  await touchSyncDevice(ctx, body.deviceId, {
    schemaVersion: body.schemaVersion,
    clientBuild: body.clientBuild,
  });

  return {
    lastMutationId: Number(results.watermark),
    minSchemaVersion: env.MIN_CLIENT_SCHEMA,
    minClientBuild: env.MIN_CLIENT_BUILD,
    results: results.outcomes,
    control: await readControlBlock(ctx.instituteId),
  };
}
