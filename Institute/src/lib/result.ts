import type { ErrorEnvelope } from "@/lib/errors";

/**
 * Server Action return contract (ADR-9): actions never throw across the wire.
 * They return this discriminated union so `useActionState`, React Query and
 * the offline outbox handle success and failure uniformly, with
 * machine-readable error codes preserved for retry classification.
 */
export type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ErrorEnvelope };

/** Successful action result. */
export function ok<T>(data: T): ActionResult<T> {
  return { ok: true, data };
}

/** Failed action result carrying an ADR-9 error envelope. */
export function fail(error: ErrorEnvelope): ActionResult<never> {
  return { ok: false, error };
}
