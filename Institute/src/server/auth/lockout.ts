import { createHash } from "node:crypto";
import { Redis } from "@upstash/redis";

/**
 * Brute-force lockout ladder (04 §6.8), keyed per normalized identifier AND
 * per source IP, counters reset on success:
 *
 * -  5 consecutive failures → 15-minute lock
 * - 10 failures             → 1-hour lock (admin notification is a later stage)
 * - 20 failures in 24 h     → locked pending admin unlock
 *
 * Lockout responses are indistinguishable from bad-password responses
 * (`AUTH_INVALID_CREDENTIALS`) to avoid oracle behavior — enforced by the
 * caller in `credentials.ts`, which returns the same `null` either way.
 *
 * Pure ladder logic over an injected {@link LockoutStore} so it unit-tests
 * without Redis. Store selection: Upstash Redis when configured, else an
 * in-process fallback (fine for local dev; serverless production must
 * configure Upstash — 04 §6.8).
 */

/** Failure counters live in a sliding 24-hour window (04 §6.8 ladder). */
export const FAILURE_WINDOW_SECONDS = 24 * 60 * 60;

/** Ladder rungs, highest first. `lockMinutes: null` = until admin unlock. */
const LADDER: ReadonlyArray<{ failures: number; lockMinutes: number | null }> = [
  { failures: 20, lockMinutes: null },
  { failures: 10, lockMinutes: 60 },
  { failures: 5, lockMinutes: 15 },
];

export interface LockState {
  /** `null` = locked until an admin unlocks. */
  until: Date | null;
}

export interface LockoutStore {
  /** Increment a failure counter; first increment starts the TTL window. */
  incrementFailures(key: string, windowSeconds: number): Promise<number>;
  clearFailures(key: string): Promise<void>;
  setLock(key: string, state: LockState): Promise<void>;
  getLock(key: string): Promise<LockState | null>;
  clearLock(key: string): Promise<void>;
}

export interface LockoutSubject {
  /** Normalized attempted identifier (lowercased email). */
  identifier: string;
  ip?: string | null;
}

export type FailureOutcome = {
  failures: number;
  /** `"none"` — not locked; `"timed"`/`"admin"` — a lock was (re)applied. */
  lockout: "none" | "timed" | "admin";
  lockedUntil?: Date | null;
  /** True exactly when this failure crossed a ladder rung (log `lockout`). */
  lockoutTriggered: boolean;
};

function identifierKey(identifier: string): string {
  const hash = createHash("sha256")
    .update(identifier.trim().toLowerCase())
    .digest("hex");
  return `authfail:id:${hash}`;
}

function ipKey(ip: string): string {
  return `authfail:ip:${ip}`;
}

function lockKeyFor(counterKey: string): string {
  return counterKey.replace("authfail:", "authlock:");
}

function subjectKeys(subject: LockoutSubject): string[] {
  const keys = [identifierKey(subject.identifier)];
  if (subject.ip) keys.push(ipKey(subject.ip));
  return keys;
}

/** True when the identifier or the source IP is currently locked out. */
export async function isLockedOut(
  store: LockoutStore,
  subject: LockoutSubject,
  now: Date = new Date(),
): Promise<boolean> {
  for (const key of subjectKeys(subject)) {
    const lock = await store.getLock(lockKeyFor(key));
    if (lock === null) continue;
    if (lock.until === null || lock.until.getTime() > now.getTime()) return true;
    // Timed lock expired — clean up lazily.
    await store.clearLock(lockKeyFor(key));
  }
  return false;
}

/** Record a failed attempt; applies ladder locks when a rung is crossed. */
export async function registerFailure(
  store: LockoutStore,
  subject: LockoutSubject,
  now: Date = new Date(),
): Promise<FailureOutcome> {
  let outcome: FailureOutcome = {
    failures: 0,
    lockout: "none",
    lockoutTriggered: false,
  };

  for (const key of subjectKeys(subject)) {
    const failures = await store.incrementFailures(key, FAILURE_WINDOW_SECONDS);
    const rung = LADDER.find((r) => failures >= r.failures);
    if (rung === undefined) {
      outcome = {
        ...outcome,
        failures: Math.max(outcome.failures, failures),
      };
      continue;
    }
    const lockedUntil =
      rung.lockMinutes === null
        ? null
        : new Date(now.getTime() + rung.lockMinutes * 60 * 1000);
    await store.setLock(lockKeyFor(key), { until: lockedUntil });
    outcome = {
      failures: Math.max(outcome.failures, failures),
      lockout: rung.lockMinutes === null ? "admin" : "timed",
      lockedUntil,
      // Only announce (login_history `lockout`) on the exact crossing rung,
      // not on every subsequent failure while already locked.
      lockoutTriggered: outcome.lockoutTriggered || failures === rung.failures,
    };
  }

  return outcome;
}

/** Successful login: counters and timed locks reset (04 §6.8). */
export async function registerSuccess(
  store: LockoutStore,
  subject: LockoutSubject,
): Promise<void> {
  for (const key of subjectKeys(subject)) {
    await store.clearFailures(key);
    await store.clearLock(lockKeyFor(key));
  }
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

interface CounterEntry {
  count: number;
  expiresAt: number;
}

/** Process-local store — dev fallback and unit-test double. */
export class InMemoryLockoutStore implements LockoutStore {
  private counters = new Map<string, CounterEntry>();
  private locks = new Map<string, LockState>();
  constructor(private readonly clock: () => number = () => Date.now()) {}

  incrementFailures(key: string, windowSeconds: number): Promise<number> {
    const now = this.clock();
    const existing = this.counters.get(key);
    if (existing === undefined || existing.expiresAt <= now) {
      this.counters.set(key, {
        count: 1,
        expiresAt: now + windowSeconds * 1000,
      });
      return Promise.resolve(1);
    }
    existing.count += 1;
    return Promise.resolve(existing.count);
  }

  clearFailures(key: string): Promise<void> {
    this.counters.delete(key);
    return Promise.resolve();
  }

  setLock(key: string, state: LockState): Promise<void> {
    this.locks.set(key, state);
    return Promise.resolve();
  }

  getLock(key: string): Promise<LockState | null> {
    return Promise.resolve(this.locks.get(key) ?? null);
  }

  clearLock(key: string): Promise<void> {
    this.locks.delete(key);
    return Promise.resolve();
  }
}

/** Upstash-Redis-backed store (04 §6.8) — one key per counter/lock. */
class RedisLockoutStore implements LockoutStore {
  constructor(private readonly redis: Redis) {}

  async incrementFailures(key: string, windowSeconds: number): Promise<number> {
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, windowSeconds);
    return count;
  }

  async clearFailures(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async setLock(key: string, state: LockState): Promise<void> {
    if (state.until === null) {
      await this.redis.set(key, "admin");
    } else {
      await this.redis.set(key, state.until.toISOString(), {
        pxat: state.until.getTime(),
      });
    }
  }

  async getLock(key: string): Promise<LockState | null> {
    const value = await this.redis.get<string>(key);
    if (value === null || value === undefined) return null;
    return { until: value === "admin" ? null : new Date(value) };
  }

  async clearLock(key: string): Promise<void> {
    await this.redis.del(key);
  }
}

let sharedStore: LockoutStore | undefined;

/** Process-wide lockout store: Upstash when configured, else in-memory. */
export function getLockoutStore(): LockoutStore {
  if (sharedStore === undefined) {
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (url && token) {
      sharedStore = new RedisLockoutStore(new Redis({ url, token }));
    } else {
      sharedStore = new InMemoryLockoutStore();
    }
  }
  return sharedStore;
}
