import { describe, expect, it } from "vitest";

import { AppError } from "@/lib/errors";
import {
  classifyFailure,
  nextOutboxAttempt,
  nextPushAttempt,
  nextSmsAttempt,
  OUTBOX_MAX_ATTEMPTS,
  SMS_MAX_ATTEMPTS,
} from "@/server/services/notifications/retry";

const NOW = new Date("2026-07-27T10:00:00.000Z");

describe("classifyFailure (ADR-9)", () => {
  it("retryable AppError prefixes → retryable", () => {
    expect(classifyFailure(new AppError("INT_UNEXPECTED", "x", 500))).toBe(
      "retryable",
    );
    expect(classifyFailure(new AppError("RATE_LIMITED", "x", 429))).toBe(
      "retryable",
    );
  });

  it("domain / validation AppErrors → terminal", () => {
    expect(classifyFailure(new AppError("NTF_INVALID_PAYLOAD", "x", 500))).toBe(
      "terminal",
    );
    expect(classifyFailure(new AppError("VAL_INVALID_INPUT", "x", 400))).toBe(
      "terminal",
    );
  });

  it("untyped errors (network, deadlock) → retryable", () => {
    expect(classifyFailure(new Error("socket hang up"))).toBe("retryable");
  });
});

describe("nextOutboxAttempt (09 §6 row 3)", () => {
  it("poison (terminal) dead-letters on the FIRST attempt", () => {
    expect(nextOutboxAttempt(1, "terminal", NOW)).toEqual({ outcome: "dead" });
  });

  it("walks the backoff ladder 1m, 5m, 15m, 1h, 6h (jitter=0)", () => {
    const minutes = [1, 5, 15, 60, 360];
    minutes.forEach((expected, index) => {
      const decision = nextOutboxAttempt(index + 1, "retryable", NOW, 0);
      expect(decision.outcome).toBe("retry");
      if (decision.outcome === "retry") {
        expect(decision.nextAttemptAt.getTime() - NOW.getTime()).toBe(
          expected * 60_000,
        );
      }
    });
  });

  it("caps at 6h beyond the ladder", () => {
    const decision = nextOutboxAttempt(7, "retryable", NOW, 0);
    expect(decision.outcome).toBe("retry");
    if (decision.outcome === "retry") {
      expect(decision.nextAttemptAt.getTime() - NOW.getTime()).toBe(
        360 * 60_000,
      );
    }
  });

  it("adds bounded jitter (≤ 20% of the step)", () => {
    const decision = nextOutboxAttempt(1, "retryable", NOW, 1);
    expect(decision.outcome).toBe("retry");
    if (decision.outcome === "retry") {
      expect(decision.nextAttemptAt.getTime() - NOW.getTime()).toBe(
        Math.round(60_000 * 1.2),
      );
    }
  });

  it(`dead-letters after ${OUTBOX_MAX_ATTEMPTS} attempts even when retryable`, () => {
    expect(nextOutboxAttempt(OUTBOX_MAX_ATTEMPTS, "retryable", NOW)).toEqual({
      outcome: "dead",
    });
    expect(
      nextOutboxAttempt(OUTBOX_MAX_ATTEMPTS - 1, "retryable", NOW, 0).outcome,
    ).toBe("retry");
  });
});

describe("nextSmsAttempt (09 §6 row 4)", () => {
  it("terminal provider errors fail immediately", () => {
    expect(nextSmsAttempt(1, "terminal", NOW)).toEqual({ outcome: "failed" });
  });

  it("retries with growing delays until the attempt cap", () => {
    const first = nextSmsAttempt(1, "retryable", NOW);
    expect(first.outcome).toBe("retry");
    if (first.outcome === "retry") {
      expect(first.retryAt.getTime()).toBeGreaterThan(NOW.getTime());
    }
    expect(nextSmsAttempt(SMS_MAX_ATTEMPTS, "retryable", NOW)).toEqual({
      outcome: "failed",
    });
    expect(nextSmsAttempt(SMS_MAX_ATTEMPTS - 1, "retryable", NOW).outcome).toBe(
      "retry",
    );
  });
});

describe("nextPushAttempt (09 §6 row 5)", () => {
  it("one retry on retryable (5xx), then failed; terminal never retries", () => {
    expect(nextPushAttempt(1, "retryable")).toBe("retry");
    expect(nextPushAttempt(2, "retryable")).toBe("failed");
    expect(nextPushAttempt(1, "terminal")).toBe("failed");
  });
});
