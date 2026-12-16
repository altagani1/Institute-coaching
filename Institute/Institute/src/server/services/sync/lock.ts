import { Redis } from "@upstash/redis";

import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { getDb } from "@/server/db/client";

/**
 * Per-device push serialization (sync-decision §5: "an Upstash lock
 * serializing concurrent pushes per device"). Two backends behind one seam:
 *
 * - **Upstash Redis** (when `UPSTASH_REDIS_REST_URL/TOKEN` are configured):
 *   `SET sync:push-lock:{deviceId} <token> NX PX 60s`. A concurrent push is
 *   REJECTED with `SYNC_PUSH_IN_PROGRESS` (retryable — the outbox backs off
 *   and retries; results of the in-flight push make the retry a no-op).
 * - **Postgres fallback** (dev / no Redis): `pg_advisory_xact_lock(
 *   hashtext(deviceId))` held on a dedicated wrapper transaction's connection
 *   for the duration of `fn` — concurrent pushes BLOCK and serialize instead
 *   of rejecting. The wrapper transaction performs no data access; the
 *   per-mutation transactions inside `fn` run on their own connections.
 *
 * Either way the invariant is the same: at most one push per device mutates
 * `sync_devices.last_mutation_id` at a time, so FIFO/idempotency checks never
 * interleave. The `(device_id, mutation_id)` primary key remains the hard
 * backstop if a Redis lock expires mid-push.
 */

const LOCK_TTL_MS = 60_000;
/** Bounded by the push batch worst case (200 mutations × slow handlers). */
const PG_LOCK_TX_TIMEOUT_MS = 120_000;

let redisClient: Redis | null | undefined;

function getRedis(): Redis | null {
  if (redisClient !== undefined) return redisClient;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  redisClient = url && token ? new Redis({ url, token }) : null;
  return redisClient;
}

/** Test hook: re-probe the Redis env on next use. */
export function resetDeviceLockForTests(): void {
  redisClient = undefined;
}

async function withRedisLock<T>(
  redis: Redis,
  deviceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `sync:push-lock:${deviceId}`;
  const token = newId();
  const acquired = await redis.set(key, token, { nx: true, px: LOCK_TTL_MS });
  if (acquired !== "OK") {
    throw new AppError(
      "SYNC_PUSH_IN_PROGRESS",
      "Another push from this device is in flight — retry shortly.",
      409,
    );
  }
  try {
    return await fn();
  } finally {
    // Release only our own token (an expired lock may have been re-acquired).
    const holder = await redis.get<string>(key);
    if (holder === token) await redis.del(key);
  }
}

async function withPgAdvisoryLock<T>(
  deviceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  // The wrapper transaction exists only to pin one connection holding the
  // advisory lock; it is released automatically at commit/rollback.
  return getDb().$transaction(
    async (lockTx) => {
      // $executeRaw: pg_advisory_xact_lock returns `void`, which $queryRaw
      // cannot deserialize.
      await lockTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${deviceId}))`;
      return fn();
    },
    { maxWait: 10_000, timeout: PG_LOCK_TX_TIMEOUT_MS },
  );
}

/** Run `fn` while holding the per-device push lock (backend per env). */
export async function withDeviceLock<T>(
  deviceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const redis = getRedis();
  if (redis !== null) return withRedisLock(redis, deviceId, fn);
  return withPgAdvisoryLock(deviceId, fn);
}
