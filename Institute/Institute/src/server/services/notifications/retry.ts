import { AppError, isRetryableCode } from "@/lib/errors";

/**
 * Retry/poison state machines (09 §6) — pure module, unit-tested with fixed
 * clocks. At-least-once execution × idempotent effects: these functions only
 * DECIDE; the dispatcher/deliverer applies decisions under dedupe keys and
 * status CAS, so a re-run after a crash re-decides identically and inserts
 * nothing new.
 */

export type FailureKind = "retryable" | "terminal";

/**
 * ADR-9 classification: `AppError` codes map through `isRetryableCode`
 * (`SYNC_*`/`RATE_*`/`INT_*` transient; domain codes terminal). Anything
 * that is NOT a typed AppError — driver timeouts, Prisma deadlocks, network
 * failures — is treated as transient: a deterministic bug then dies at the
 * attempt cap instead of instantly, which is the safer default for
 * infrastructure faults.
 */
export function classifyFailure(error: unknown): FailureKind {
  if (error instanceof AppError) {
    return isRetryableCode(error.code) ? "retryable" : "terminal";
  }
  return "retryable";
}

/* -------------------------------------------------------------------------- *
 * Outbox event fan-out (09 §6 row 3)
 * -------------------------------------------------------------------------- */

/** Backoff ladder: 1 m, 5 m, 15 m, 1 h, 6 h (cap) + jitter. */
export const OUTBOX_BACKOFF_MINUTES = [1, 5, 15, 60, 360] as const;
export const OUTBOX_MAX_ATTEMPTS = 8;
/** Max jitter added on top of the ladder step (fraction of the step). */
const JITTER_FRACTION = 0.2;

export type OutboxDecision =
  | { outcome: "retry"; nextAttemptAt: Date }
  | { outcome: "dead" };

/**
 * Decide an outbox event's fate after a failed attempt. `attempts` is the
 * count INCLUDING the attempt that just failed. Poison events (terminal
 * failure class — bad payload, render error, unregistered type) go `dead` on
 * the FIRST attempt so the queue never wedges behind them (09 §6).
 */
export function nextOutboxAttempt(
  attempts: number,
  kind: FailureKind,
  now: Date,
  jitter: number = Math.random(),
): OutboxDecision {
  if (kind === "terminal" || attempts >= OUTBOX_MAX_ATTEMPTS) {
    return { outcome: "dead" };
  }
  const step =
    OUTBOX_BACKOFF_MINUTES[
      Math.min(attempts, OUTBOX_BACKOFF_MINUTES.length) - 1
    ] ?? 360;
  const delayMs = step * 60_000 * (1 + JITTER_FRACTION * clamp01(jitter));
  return {
    outcome: "retry",
    nextAttemptAt: new Date(now.getTime() + Math.round(delayMs)),
  };
}

/* -------------------------------------------------------------------------- *
 * SMS delivery attempts (09 §6 row 4)
 * -------------------------------------------------------------------------- */

/** 5 attempts total over ~24 h, then the notification is `failed`. */
export const SMS_MAX_ATTEMPTS = 5;
/** Re-queue delays after in-batch retries are exhausted: 1 h then 6 h. */
export const SMS_RETRY_DELAY_MINUTES = [15, 60, 360, 360] as const;

export type DeliveryDecision =
  | { outcome: "retry"; retryAt: Date }
  | { outcome: "failed" };

/**
 * Decide an SMS notification's fate after a failed delivery attempt.
 * `attemptNo` is the attempt that just failed (1-based). Terminal provider
 * errors (invalid recipient) fail immediately.
 */
export function nextSmsAttempt(
  attemptNo: number,
  kind: FailureKind,
  now: Date,
): DeliveryDecision {
  if (kind === "terminal" || attemptNo >= SMS_MAX_ATTEMPTS) {
    return { outcome: "failed" };
  }
  const delayMinutes =
    SMS_RETRY_DELAY_MINUTES[
      Math.min(attemptNo, SMS_RETRY_DELAY_MINUTES.length) - 1
    ] ?? 360;
  return {
    outcome: "retry",
    retryAt: new Date(now.getTime() + delayMinutes * 60_000),
  };
}

/* -------------------------------------------------------------------------- *
 * Web Push attempts (09 §6 row 5)
 * -------------------------------------------------------------------------- */

/** One retry on 5xx (next dispatcher tick), then failed; 410 never retries. */
export const PUSH_MAX_ATTEMPTS = 2;

export function nextPushAttempt(
  attemptNo: number,
  kind: FailureKind,
): "retry" | "failed" {
  if (kind === "terminal" || attemptNo >= PUSH_MAX_ATTEMPTS) return "failed";
  return "retry";
}

function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}
