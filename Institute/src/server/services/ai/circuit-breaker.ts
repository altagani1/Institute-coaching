import { Redis } from "@upstash/redis";

import { AppError } from "@/lib/errors";
import { logger } from "@/server/logger";
import type { CircuitBreaker } from "@/server/services/ai/ports";

/**
 * AI circuit breaker (10 §5): opens for {@link OPEN_SECONDS} after
 * {@link FAILURE_THRESHOLD} consecutive 5xx/529s, so an Anthropic incident
 * degrades to "papers without AI" (the random generator stays available),
 * never "no papers". Upstash-backed when configured (shared across
 * serverless instances); per-process in-memory fallback otherwise (dev).
 */

export const FAILURE_THRESHOLD = 3;
export const OPEN_SECONDS = 300;

const STATE_KEY = "ai:cb:open";
const FAILS_KEY = "ai:cb:fails";

function openError(): AppError {
  return new AppError(
    "QBK_AI_UNAVAILABLE",
    "AI generation is temporarily unavailable — try again in a few minutes, " +
      "or use the random generator instead.",
    503,
    { details: { retryAfterSeconds: OPEN_SECONDS } },
  );
}

/* ─── In-memory (dev / tests) ────────────────────────────────────────────── */

export class InMemoryCircuitBreaker implements CircuitBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  assertClosed(): Promise<void> {
    if (this.clock() < this.openUntil) return Promise.reject(openError());
    return Promise.resolve();
  }

  recordFailure(): Promise<void> {
    this.failures += 1;
    if (this.failures >= FAILURE_THRESHOLD) {
      this.openUntil = this.clock() + OPEN_SECONDS * 1000;
      this.failures = 0;
    }
    return Promise.resolve();
  }

  recordSuccess(): Promise<void> {
    this.failures = 0;
    this.openUntil = 0;
    return Promise.resolve();
  }
}

/* ─── Upstash-backed ─────────────────────────────────────────────────────── */

class UpstashCircuitBreaker implements CircuitBreaker {
  constructor(private readonly redis: Redis) {}

  async assertClosed(): Promise<void> {
    const open = await this.redis.get(STATE_KEY);
    if (open !== null) throw openError();
  }

  async recordFailure(): Promise<void> {
    const failures = await this.redis.incr(FAILS_KEY);
    // Consecutive-failure window: counts decay after 10 minutes idle.
    await this.redis.expire(FAILS_KEY, 600);
    if (failures >= FAILURE_THRESHOLD) {
      await this.redis.set(STATE_KEY, "1", { ex: OPEN_SECONDS });
      await this.redis.del(FAILS_KEY);
      logger.warn("AI circuit breaker OPEN for %d seconds", OPEN_SECONDS);
    }
  }

  async recordSuccess(): Promise<void> {
    await this.redis.del(FAILS_KEY);
  }
}

/* ─── Factory ────────────────────────────────────────────────────────────── */

let cached: CircuitBreaker | undefined;

export function getCircuitBreaker(): CircuitBreaker {
  if (cached !== undefined) return cached;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  cached =
    url && token
      ? new UpstashCircuitBreaker(new Redis({ url, token }))
      : new InMemoryCircuitBreaker();
  return cached;
}

/** Test hook. */
export function resetCircuitBreakerForTests(): void {
  cached = undefined;
}
