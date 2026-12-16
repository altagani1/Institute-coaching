import { v7 as uuidv7, validate as uuidValidate } from "uuid";

/**
 * Identifiers (ADR-3): every primary key is a client-generated UUIDv7 —
 * offline devices mint stable, immediately-referenceable ids that survive
 * sync; the server generates the same way for server-originated rows.
 *
 * UUIDv7 is time-ordered: ids sort lexicographically by creation time, and
 * the `uuid` package guarantees in-process monotonicity within the same
 * millisecond via its sequence counter — B-tree inserts stay right-leaning.
 *
 * Human-facing business numbers (`receipt_no`, `admission_no`, …) are NOT
 * ids; they are server-allocated from `number_sequences` (ADR-3, sync spec).
 */

/** Mint a new UUIDv7 primary key. */
export function newId(): string {
  return uuidv7();
}

/** True when `value` is a valid UUID of any version. */
export function isUuid(value: string): boolean {
  return uuidValidate(value);
}
