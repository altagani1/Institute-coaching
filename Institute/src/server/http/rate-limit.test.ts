import { beforeEach, describe, expect, it } from "vitest";

import {
  checkRateLimit,
  getRateLimiter,
  InMemoryRateLimiter,
  RATE_LIMIT_POLICIES,
  resetRateLimitersForTests,
  type RateLimitPolicy,
} from "@/server/http/rate-limit";

const POLICY: RateLimitPolicy = { limit: 3, windowSeconds: 60, scope: "user" };

describe("InMemoryRateLimiter", () => {
  it("allows up to the budget, then blocks", async () => {
    const limiter = new InMemoryRateLimiter(POLICY, () => 1_000_000);
    for (let i = 0; i < 3; i += 1) {
      const decision = await limiter.limit("u1");
      expect(decision.success).toBe(true);
      expect(decision.limit).toBe(3);
    }
    const blocked = await limiter.limit("u1");
    expect(blocked.success).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("keys are independent", async () => {
    const limiter = new InMemoryRateLimiter(POLICY, () => 1_000_000);
    for (let i = 0; i < 3; i += 1) await limiter.limit("u1");
    expect((await limiter.limit("u1")).success).toBe(false);
    expect((await limiter.limit("u2")).success).toBe(true);
  });

  it("slides: hits expire once they leave the window", async () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter(POLICY, () => now);
    for (let i = 0; i < 3; i += 1) await limiter.limit("u1");
    expect((await limiter.limit("u1")).success).toBe(false);

    now += 61_000; // past the 60 s window
    const decision = await limiter.limit("u1");
    expect(decision.success).toBe(true);
    expect(decision.remaining).toBe(2);
  });

  it("reports reset relative to the oldest hit in the window", async () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter(POLICY, () => now);
    await limiter.limit("u1");
    now += 30_000;
    for (let i = 0; i < 2; i += 1) await limiter.limit("u1");
    const blocked = await limiter.limit("u1");
    expect(blocked.success).toBe(false);
    // Oldest hit at t=1_000_000 → window frees at t=1_060_000, i.e. 30 s out.
    expect(blocked.retryAfterSeconds).toBe(30);
  });
});

describe("policy catalog (03 §6, binding budgets)", () => {
  it("matches the doc table", () => {
    expect(RATE_LIMIT_POLICIES["sync-push"]).toEqual({
      limit: 30,
      windowSeconds: 60,
      scope: "device",
    });
    expect(RATE_LIMIT_POLICIES["sync-pull"]).toEqual({
      limit: 60,
      windowSeconds: 60,
      scope: "device",
    });
    // Amended from the doc table's 6/10 min: that budget was per-RUN
    // thinking, but the wire protocol spends one request per table page
    // (39 mirror tables) — see the policy-table comment in rate-limit.ts.
    expect(RATE_LIMIT_POLICIES["sync-bootstrap"]).toEqual({
      limit: 100,
      windowSeconds: 600,
      scope: "device",
    });
    // Amended from the doc table's 5/h — see the policy-table comment.
    expect(RATE_LIMIT_POLICIES["sync-register-device"]).toEqual({
      limit: 20,
      windowSeconds: 3600,
      scope: "user",
    });
    expect(RATE_LIMIT_POLICIES["auth-login"]).toEqual({
      limit: 10,
      windowSeconds: 900,
      scope: "ip",
    });
    expect(RATE_LIMIT_POLICIES["auth-token"]).toEqual({
      limit: 10,
      windowSeconds: 60,
      scope: "session",
    });
    expect(RATE_LIMIT_POLICIES.exports).toEqual({
      limit: 10,
      windowSeconds: 60,
      scope: "user",
    });
    expect(RATE_LIMIT_POLICIES["webhook-sms"]).toEqual({
      limit: 600,
      windowSeconds: 60,
      scope: "provider",
    });
    expect(RATE_LIMIT_POLICIES["action-backstop"]).toEqual({
      limit: 240,
      windowSeconds: 60,
      scope: "user",
    });
    expect(RATE_LIMIT_POLICIES.default).toEqual({
      limit: 120,
      windowSeconds: 60,
      scope: "user",
    });
  });
});

describe("getRateLimiter fallback", () => {
  beforeEach(() => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    resetRateLimitersForTests();
  });

  it("returns the in-memory fallback when Upstash is not configured", () => {
    const limiter = getRateLimiter("auth-token");
    expect(limiter).toBeInstanceOf(InMemoryRateLimiter);
  });

  it("caches one limiter instance per policy key", () => {
    expect(getRateLimiter("exports")).toBe(getRateLimiter("exports"));
    expect(getRateLimiter("exports")).not.toBe(getRateLimiter("default"));
  });

  it("checkRateLimit enforces the policy budget end to end", async () => {
    // auth-token: 10/min/session.
    for (let i = 0; i < 10; i += 1) {
      expect((await checkRateLimit("auth-token", "sid-1")).success).toBe(true);
    }
    const blocked = await checkRateLimit("auth-token", "sid-1");
    expect(blocked.success).toBe(false);
    expect((await checkRateLimit("auth-token", "sid-2")).success).toBe(true);
  });
});
