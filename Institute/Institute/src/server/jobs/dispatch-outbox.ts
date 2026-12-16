import "server-only";

import { Redis } from "@upstash/redis";

import { newId } from "@/lib/ids";
import { childLogger } from "@/server/logger";
import {
  drainOutbox,
  type DrainOptions,
  type DrainStats,
} from "@/server/services/notifications/dispatcher";

/**
 * `dispatch-outbox` (09 §5.2 catalog row 1): the MINUTELY Vercel Cron tick —
 * the correctness backstop for every `after()` fast-path drain. No
 * `job_runs` period gate here (idempotency = `SKIP LOCKED` claims +
 * dedupe-key uniques); a Redis `SET NX` lock (TTL 55 s) merely keeps
 * concurrent drains from stampeding — overlap is harmless, so a missing
 * Redis env (dev) simply skips the lock.
 */

export const DISPATCH_OUTBOX_JOB_KEY = "dispatch-outbox";

const LOCK_KEY = "lock:dispatch-outbox";
const LOCK_TTL_MS = 55_000;

function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? new Redis({ url, token }) : null;
}

export type DispatchOutboxResult =
  | ({ skipped: false } & DrainStats)
  | { skipped: true; reason: "locked" };

export async function runDispatchOutbox(
  options: DrainOptions = {},
): Promise<DispatchOutboxResult> {
  const requestId = options.requestId ?? "cron";
  const redis = getRedis();

  if (redis === null) {
    const stats = await drainOutbox({ ...options, requestId });
    return { skipped: false, ...stats };
  }

  const token = newId();
  const acquired = await redis.set(LOCK_KEY, token, {
    nx: true,
    px: LOCK_TTL_MS,
  });
  if (acquired !== "OK") {
    return { skipped: true, reason: "locked" };
  }
  try {
    const stats = await drainOutbox({ ...options, requestId });
    return { skipped: false, ...stats };
  } finally {
    try {
      // Best-effort release; TTL is the backstop (overlap is harmless).
      const current = await redis.get<string>(LOCK_KEY);
      if (current === token) await redis.del(LOCK_KEY);
    } catch (error) {
      childLogger({ requestId, surface: DISPATCH_OUTBOX_JOB_KEY }).warn(
        { err: error },
        "dispatch-outbox lock release failed (TTL will expire it)",
      );
    }
  }
}
