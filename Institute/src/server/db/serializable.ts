import { Prisma } from "@prisma/client";

import { AppError } from "@/lib/errors";

/**
 * SERIALIZABLE retry loop (03 §5.3). Money paths — `fees.recordPayment`,
 * `fees.voidPayment`, `expenses.createVoucher`, held-payment resolution — run
 * at SERIALIZABLE isolation and MUST tolerate `40001 serialization_failure`:
 * Postgres aborts one of two conflicting transactions and the loser is simply
 * retried.
 *
 * `fn` must open the transaction itself at SERIALIZABLE isolation — the
 * composed helper `withSerializableTenantTransaction` (rls.ts) does exactly
 * that and is what money handlers call; this module stays free of client /
 * `server-only` imports so the retry logic is unit-testable.
 */

export interface SerializableOptions {
  /** Retries after the first attempt (default 3 → up to 4 attempts). */
  retries?: number;
}

const DEFAULT_RETRIES = 3;
const BASE_BACKOFF_MS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True for Postgres `40001` (surfaced by the pg driver adapter, possibly
 * nested in `cause`) and Prisma's `P2034` transaction-conflict code.
 *
 * Prisma 7's `@prisma/adapter-pg` REPLACES the raw SQLSTATE with a
 * `DriverAdapterError` whose `cause` is `{ kind: "TransactionWriteConflict" }`
 * (its `40001` switch arm drops the code entirely), so the `kind` sentinel
 * must be matched too — without it, serializable money SAs (voidPayment,
 * resolveHeldPayment) rethrow instead of retrying and spuriously fail under
 * concurrent pushes.
 */
export function isSerializationFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth++) {
    if (
      current instanceof Prisma.PrismaClientKnownRequestError &&
      current.code === "P2034"
    ) {
      return true;
    }
    if (typeof current !== "object") return false;
    const record = current as {
      code?: unknown;
      kind?: unknown;
      meta?: unknown;
      cause?: unknown;
    };
    if (record.code === "40001") return true;
    if (record.kind === "TransactionWriteConflict") return true;
    if (
      typeof record.meta === "object" &&
      record.meta !== null &&
      (record.meta as { code?: unknown }).code === "40001"
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * Run `fn` (one SERIALIZABLE transaction attempt), retrying serialization
 * failures with jittered exponential backoff; any other error rethrows
 * immediately. After exhausting retries, surfaces
 * `INT_SERIALIZATION_RETRY_EXHAUSTED` (retryable per ADR-9 — the offline
 * outbox may try again later).
 */
export async function runSerializable<T>(
  fn: (attempt: number) => Promise<T>,
  options?: SerializableOptions,
): Promise<T> {
  const retries = options?.retries ?? DEFAULT_RETRIES;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const backoff = BASE_BACKOFF_MS * 2 ** (attempt - 1);
      await sleep(backoff + Math.random() * backoff);
    }
    try {
      return await fn(attempt);
    } catch (error) {
      if (!isSerializationFailure(error)) throw error;
      lastError = error;
    }
  }

  throw new AppError(
    "INT_SERIALIZATION_RETRY_EXHAUSTED",
    "The operation kept conflicting with concurrent writes. Please retry.",
    503,
    { cause: lastError },
  );
}
