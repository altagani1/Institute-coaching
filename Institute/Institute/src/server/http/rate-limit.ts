import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

import { logger } from "@/server/logger";

/**
 * Rate limiting (03 §6): `@upstash/ratelimit` sliding windows invoked inside
 * the `createRoute` / `defineAction` wrappers — never in `proxy.ts`, because
 * meaningful keys need identity (user/device/session/institute), which only
 * the wrapper has after auth. On limit: `429` + `RATE_LIMITED` envelope +
 * `Retry-After`; the offline outbox and React Query treat `RATE_*` as
 * retryable (ADR-9).
 *
 * Backend selection: Upstash Redis when `UPSTASH_REDIS_REST_URL/TOKEN` are
 * configured, else an in-process sliding-window fallback (dev only — each
 * serverless instance would otherwise count separately; a warning is logged
 * once). Upstash env is read via `process.env` (matching `lockout.ts`) so the
 * lazily-cached `env` parse order never decides which backend wins.
 *
 * No `server-only` import: the limiter core is pure and unit-tested; only
 * server modules import it (ADR-1 boundaries keep it out of client bundles).
 */

export type RateLimitScope =
  | "ip"
  | "user"
  | "session"
  | "device"
  | "institute"
  | "provider";

export interface RateLimitPolicy {
  /** Requests allowed per window. */
  readonly limit: number;
  readonly windowSeconds: number;
  /** Which identity the budget is keyed by (resolved by `createRoute`). */
  readonly scope: RateLimitScope;
}

/**
 * The 03 §6 budget table (binding), verbatim. Keys are referenced by
 * `createRoute({ rateLimit })` and `defineAction`.
 *
 * Notes:
 * - `auth-login` covers only the per-IP half of the login row; the
 *   per-identifier half is owned by the 04 §6.8 lockout ladder
 *   (`src/server/auth/lockout.ts`), which is stricter and stateful.
 * - `polling` is the shared 60/min/user budget for `GET /api/v1/dashboard/*`
 *   and `GET /api/v1/notifications`.
 * - `ai-generations` is dual-budget: the per-user key here plus
 *   `ai-generations-institute` checked by the AI route (doc 10 §7).
 * - `/api/v1/cron/*` and `/api/v1/jobs/*` are deliberately absent — trusted,
 *   secret/signature-authenticated surfaces (03 §6).
 */
export const RATE_LIMIT_POLICIES = {
  "sync-push": { limit: 30, windowSeconds: 60, scope: "device" },
  "sync-pull": { limit: 60, windowSeconds: 60, scope: "device" },
  // 03 §6 budgeted "6/10 min" thinking in bootstrap RUNS, but the wire
  // protocol chunks ONE TABLE PAGE PER REQUEST (sync-decision §5 graft G3;
  // 39 mirror tables today) — a fresh device needs 40+ requests for its
  // first snapshot, so the run-shaped budget deadlocked first sign-in on
  // every new device. 100/10 min still caps abuse (~2 full re-bootstraps
  // per window) while letting one honest bootstrap complete with paging
  // headroom.
  "sync-bootstrap": { limit: 100, windowSeconds: 600, scope: "device" },
  // Raised from the doc table's 5/h: onboarding a front desk (or a QA run)
  // legitimately registers several devices for one user within an hour;
  // 20/h still throttles device-mint abuse (each device is separately
  // budgeted for bootstrap/pull/push anyway).
  "sync-register-device": { limit: 20, windowSeconds: 3600, scope: "user" },
  "auth-login": { limit: 10, windowSeconds: 900, scope: "ip" },
  "auth-token": { limit: 10, windowSeconds: 60, scope: "session" },
  exports: { limit: 10, windowSeconds: 60, scope: "user" },
  "ai-generations": { limit: 5, windowSeconds: 60, scope: "user" },
  "ai-generations-institute": {
    limit: 30,
    windowSeconds: 3600,
    scope: "institute",
  },
  polling: { limit: 60, windowSeconds: 60, scope: "user" },
  "webhook-sms": { limit: 600, windowSeconds: 60, scope: "provider" },
  "action-backstop": { limit: 240, windowSeconds: 60, scope: "user" },
  default: { limit: 120, windowSeconds: 60, scope: "user" },
} as const satisfies Record<string, RateLimitPolicy>;

export type RateLimitPolicyKey = keyof typeof RATE_LIMIT_POLICIES;

export interface RateLimitDecision {
  success: boolean;
  /** The policy budget. */
  limit: number;
  remaining: number;
  /** Epoch ms when the window resets. */
  reset: number;
  /** Whole seconds until reset — the `Retry-After` value when blocked. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  limit(identifier: string): Promise<RateLimitDecision>;
}

// ---------------------------------------------------------------------------
// In-memory fallback (dev / unit tests)
// ---------------------------------------------------------------------------

/** Opportunistic GC threshold — prune dead identifiers past this many keys. */
const IN_MEMORY_GC_THRESHOLD = 10_000;

/**
 * Exact sliding-window log over a Map. Dev-only fallback: per-process state
 * is meaningless across serverless instances. Injectable clock for tests.
 */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly policy: RateLimitPolicy,
    private readonly clock: () => number = Date.now,
  ) {}

  limit(identifier: string): Promise<RateLimitDecision> {
    const now = this.clock();
    const windowMs = this.policy.windowSeconds * 1000;
    const cutoff = now - windowMs;

    if (this.hits.size > IN_MEMORY_GC_THRESHOLD) this.gc(cutoff);

    const timestamps = (this.hits.get(identifier) ?? []).filter(
      (t) => t > cutoff,
    );
    const success = timestamps.length < this.policy.limit;
    if (success) timestamps.push(now);
    this.hits.set(identifier, timestamps);

    const oldest = timestamps[0] ?? now;
    const reset = oldest + windowMs;
    return Promise.resolve({
      success,
      limit: this.policy.limit,
      remaining: Math.max(0, this.policy.limit - timestamps.length),
      reset,
      retryAfterSeconds: Math.max(1, Math.ceil((reset - now) / 1000)),
    });
  }

  private gc(cutoff: number): void {
    for (const [key, timestamps] of this.hits) {
      if (timestamps.every((t) => t <= cutoff)) this.hits.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Upstash backend
// ---------------------------------------------------------------------------

class UpstashRateLimiter implements RateLimiter {
  private readonly ratelimit: Ratelimit;

  constructor(redis: Redis, key: RateLimitPolicyKey, policy: RateLimitPolicy) {
    this.ratelimit = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(
        policy.limit,
        `${policy.windowSeconds} s`,
      ),
      prefix: `rl:${key}`,
    });
  }

  async limit(identifier: string): Promise<RateLimitDecision> {
    const { success, limit, remaining, reset } =
      await this.ratelimit.limit(identifier);
    return {
      success,
      limit,
      remaining,
      reset,
      retryAfterSeconds: Math.max(1, Math.ceil((reset - Date.now()) / 1000)),
    };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

const limiters = new Map<RateLimitPolicyKey, RateLimiter>();
/** `undefined` = not probed yet; `null` = probed, Upstash not configured. */
let redisClient: Redis | null | undefined;
let warnedFallback = false;

function getRedis(): Redis | null {
  if (redisClient !== undefined) return redisClient;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  redisClient = url && token ? new Redis({ url, token }) : null;
  return redisClient;
}

/**
 * E2E escape hatch: `RATE_LIMIT_RELAXED=1` multiplies every budget ×10.
 * The suite drives one server at production-user density from a single IP
 * with parallel fresh devices; the binding budgets stay authoritative for
 * every real deployment (the flag is set only by playwright.config.ts's
 * webServer). Never set this in production.
 */
function relaxedMultiplier(): number {
  return process.env.RATE_LIMIT_RELAXED === "1" ? 10 : 1;
}

/** Process-wide limiter per policy key: Upstash when configured, else memory. */
export function getRateLimiter(key: RateLimitPolicyKey): RateLimiter {
  const cached = limiters.get(key);
  if (cached !== undefined) return cached;

  const basePolicy = RATE_LIMIT_POLICIES[key];
  const multiplier = relaxedMultiplier();
  const policy: RateLimitPolicy =
    multiplier === 1
      ? basePolicy
      : { ...basePolicy, limit: basePolicy.limit * multiplier };
  const redis = getRedis();
  let limiter: RateLimiter;
  if (redis !== null) {
    limiter = new UpstashRateLimiter(redis, key, policy);
  } else {
    if (!warnedFallback) {
      warnedFallback = true;
      logger.warn(
        "Rate limiting is using the in-process fallback (dev only) — " +
          "configure UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN " +
          "in production (03 §6).",
      );
    }
    limiter = new InMemoryRateLimiter(policy);
  }
  limiters.set(key, limiter);
  return limiter;
}

/** One-call check used by the route/action wrappers. */
export async function checkRateLimit(
  key: RateLimitPolicyKey,
  identifier: string,
): Promise<RateLimitDecision> {
  return getRateLimiter(key).limit(identifier);
}

/** Test hook: drop cached limiters and the probed Redis client. */
export function resetRateLimitersForTests(): void {
  limiters.clear();
  redisClient = undefined;
  warnedFallback = false;
}
