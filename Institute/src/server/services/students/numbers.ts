import { AppError } from "@/lib/errors";

/**
 * Business-number allocation from `number_sequences` (ADR-3): gapless,
 * institute-scoped counters allocated with `UPDATE … RETURNING` inside the
 * caller's transaction — identical mechanism to the seed's `allocateNumber`,
 * so seeded and runtime numbers share one book.
 *
 * Kinds used by the students module (07 §3.3):
 * - `admission` — institute-lifetime admission numbers (provisioned with
 *   prefix `ADM-`, pad 6).
 * - `roll:<classId>:<sectionId>:<batchId>` — per-section roll counters,
 *   created ON DEMAND at first enrollment into the group (prefix ``, pad 2 —
 *   seed parity).
 */

/** Structural tx: satisfied by TenantTransaction and TransactionClient. */
export interface SequenceTx {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
}

interface AllocatedRow {
  value: bigint;
  prefix: string;
  pad_width: number;
}

function format(row: AllocatedRow): string {
  return `${row.prefix}${String(row.value).padStart(row.pad_width, "0")}`;
}

async function takeNext(
  tx: SequenceTx,
  instituteId: string,
  kind: string,
): Promise<AllocatedRow | undefined> {
  const rows = await tx.$queryRaw<AllocatedRow[]>`
    UPDATE number_sequences
       SET next_value = next_value + 1
     WHERE institute_id = ${instituteId}::uuid AND kind = ${kind}
    RETURNING next_value - 1 AS value, prefix, pad_width`;
  return rows[0];
}

export interface SequenceCreateSpec {
  prefix: string;
  padWidth: number;
}

/**
 * Allocate the next number of `kind`. When the sequence row does not exist
 * yet and `createWith` is given, it is created on demand (concurrency-safe:
 * `ON CONFLICT DO NOTHING` + retry). Without `createWith`, a missing row is
 * an `INT_SEQUENCE_MISSING` (provisioning bug).
 */
export async function allocateBusinessNumber(
  tx: SequenceTx,
  instituteId: string,
  kind: string,
  createWith?: SequenceCreateSpec,
): Promise<string> {
  const first = await takeNext(tx, instituteId, kind);
  if (first !== undefined) return format(first);

  if (createWith === undefined) {
    throw new AppError(
      "INT_SEQUENCE_MISSING",
      `number_sequences row missing for kind '${kind}' — provisioning must create it (02 §17.2).`,
      500,
    );
  }

  // First allocation of an on-demand kind: insert claims value 1 directly.
  const inserted = await tx.$queryRaw<AllocatedRow[]>`
    INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
    VALUES (${instituteId}::uuid, ${kind}, ${createWith.prefix}, 2, ${createWith.padWidth})
    ON CONFLICT (institute_id, kind) DO NOTHING
    RETURNING 1::bigint AS value, prefix, pad_width`;
  const claimed = inserted[0];
  if (claimed !== undefined) return format(claimed);

  // Lost the insert race — the row now exists; take the next value normally.
  const second = await takeNext(tx, instituteId, kind);
  if (second === undefined) {
    throw new AppError(
      "INT_SEQUENCE_MISSING",
      `number_sequences row for kind '${kind}' vanished mid-allocation.`,
      500,
    );
  }
  return format(second);
}

/** Per-group roll-number book id (ADR-3 kind format; seed parity). */
export function rollSequenceKind(
  classId: string,
  sectionId: string,
  batchId: string,
): string {
  return `roll:${classId}:${sectionId}:${batchId}`;
}

/** Seed-parity spec for on-demand roll books (prefix '', pad 2). */
export const ROLL_SEQUENCE_SPEC: SequenceCreateSpec = { prefix: "", padWidth: 2 };
