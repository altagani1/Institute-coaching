import { z } from "zod";
import { isValidCivilDate, type CivilDate } from "@/lib/dates";
import type { ErrorCode } from "@/lib/errors";
import { decodeHlc, encodeHlc, type Hlc } from "@/lib/hlc";
import { paisaFromJSON } from "@/lib/money";

/**
 * Sync wire protocol — the SHARED client/server contract.
 *
 * Transcribed from `docs/architecture/context/sync-decision.md` §5 (protocol),
 * §3 (metadata), §4/§6 (mutation catalog + conflict vocabulary), §8 (version
 * gates), expanded by `docs/architecture/05-offline-pwa.md`. Both the client
 * core (`src/offline/`) and the server core (`src/server/services/sync/`,
 * `src/app/api/v1/sync/`) build against this file — nothing sync-shaped
 * crosses the wire without parsing through a schema defined here.
 *
 * ## Serialization rules (binding)
 *
 * - **Money** is integer paisa transported as decimal **strings**
 *   (`paisaToJSON`/`paisaFromJSON` in `src/lib/money.ts`): JSON cannot carry
 *   bigint, and `Number` silently loses precision past 2^53. The spec's
 *   informal jsonc example shows `"amountPaisa": 350000` as a number; the
 *   ratified transport (money.ts, Stage A) is the string form —
 *   {@link PaisaStringSchema}.
 * - **Calendar-day facts** (`attendance_date`, `due_date`, …) are civil
 *   `'YYYY-MM-DD'` strings (ADR-8) — {@link CivilDateStringSchema}. Instants
 *   (`collected_at`, `deleted_at`, `serverTime`) are ISO 8601 strings —
 *   {@link IsoInstantSchema}.
 * - **`row_version` (bigint) is a string on the wire** — cursors, row images
 *   and `effects.rowVersions` all use {@link RowVersionStringSchema}. (The
 *   spec's pull example already writes the cursor as `"184223"`; its
 *   `effects.rowVersions: [184301]` number form is normalized to strings for
 *   the same 2^53 reason.)
 * - **Casing:** protocol envelope fields are camelCase (`deviceId`,
 *   `schemaVersion`, `lastMutationId` — exactly as the spec's own examples).
 *   Row images inside `changes`/`rows` are **snake_case, identical to the
 *   Postgres `@@map` output** (sync-decision §2: the local mirror uses the
 *   same table and column names as Postgres, so pulled rows are upserted into
 *   Dexie verbatim with zero key mapping).
 * - **HLC encoding:** `<millis13>-<counter4hex>-<deviceCode>` with `-`
 *   separators, as ratified by the committed `src/lib/hlc.ts`
 *   (`encodeHlc`/`decodeHlc`). The spec's §3.1 prose shows `:` separators;
 *   the code encoding is canonical — {@link HlcStringSchema} refines via
 *   `decodeHlc`.
 */

/* -------------------------------------------------------------------------- *
 * Primitives
 * -------------------------------------------------------------------------- */

/** Any-version UUID — references to rows that may predate UUIDv7 minting. */
export const UuidSchema = z.uuid();

/** Client-minted primary keys are UUIDv7 (ADR-3; `newId()` in `src/lib/ids.ts`). */
export const UuidV7Schema = z.uuidv7();

/** ISO 8601 instant (timestamptz on the wire); `Z` or numeric offset. */
export const IsoInstantSchema = z.iso.datetime({ offset: true });

/** Civil `'YYYY-MM-DD'` date (ADR-8) — validated as a real calendar day. */
export const CivilDateStringSchema = z.custom<CivilDate>(
  (value) => typeof value === "string" && isValidCivilDate(value),
  "Expected a valid 'YYYY-MM-DD' civil date",
);
export type CivilDateString = CivilDate;

declare const hlcStringBrand: unique symbol;
/** An encoded HLC (`encodeHlc` output): `<millis13>-<counter4hex>-<device>`. */
export type HlcString = string & { readonly [hlcStringBrand]: true };

/** Refines via `decodeHlc` — accepts exactly what `encodeHlc` produces. */
export const HlcStringSchema = z.custom<HlcString>((value) => {
  if (typeof value !== "string") return false;
  try {
    decodeHlc(value);
    return true;
  } catch {
    return false;
  }
}, "Expected an encoded HLC ('<millis13>-<counter4hex>-<deviceCode>')");

/** Encode an {@link Hlc} to its branded wire form. */
export function toHlcString(hlc: Hlc): HlcString {
  return encodeHlc(hlc) as HlcString;
}

declare const rowVersionBrand: unique symbol;
/** Per-institute `row_version` counter value (bigint) as a wire string. */
export type RowVersionString = string & { readonly [rowVersionBrand]: true };

const ROW_VERSION_PATTERN = /^(?:0|[1-9]\d*)$/;

/** Non-negative decimal integer string; `"0"` is the pre-bootstrap cursor. */
export const RowVersionStringSchema = z.custom<RowVersionString>(
  (value) => typeof value === "string" && ROW_VERSION_PATTERN.test(value),
  "Expected a non-negative integer string (bigint row_version on the wire)",
);

/** Serialize a `row_version` bigint for the wire. */
export function toRowVersionString(value: bigint): RowVersionString {
  if (value < 0n) {
    throw new RangeError(`row_version must be non-negative, got ${value}`);
  }
  return value.toString() as RowVersionString;
}

/** Parse a wire cursor back into a bigint. */
export function rowVersionToBigInt(value: RowVersionString): bigint {
  return BigInt(value);
}

/**
 * Integer paisa as a decimal string (ADR-7 transport form). Per-handler
 * `args` schemas in `src/features/<module>/schemas.ts` use this for every
 * `*_paisa` field; convert with `paisaFromJSON`/`paisaToJSON`.
 */
export const PaisaStringSchema = z.string().refine((value) => {
  try {
    paisaFromJSON(value);
    return true;
  } catch {
    return false;
  }
}, "Expected integer paisa as a decimal string");

declare const deviceCodeBrand: unique symbol;
/** 4-char RFC 4648 base32 device code (e.g. `K7QX`), unique per institute. */
export type DeviceCode = string & { readonly [deviceCodeBrand]: true };

export const DEVICE_CODE_PATTERN = /^[A-Z2-7]{4}$/;

export const DeviceCodeSchema = z.custom<DeviceCode>(
  (value) => typeof value === "string" && DEVICE_CODE_PATTERN.test(value),
  "Expected a 4-character base32 device code (A-Z, 2-7)",
);

/** Snake_case Postgres table name, as produced by Prisma `@@map`. */
export const SyncTableNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, "Expected a snake_case table name");

/* -------------------------------------------------------------------------- *
 * Provisional business numbers (sync-decision §6, fulfilling ADR-3)
 * -------------------------------------------------------------------------- */

/** `PRV-{deviceCode}-{zeroPad(localSeq, 6)}` — printed offline receipt refs. */
export const PROVISIONAL_NO_PATTERN = /^PRV-[A-Z2-7]{4}-\d{6,}$/;

/** Width of the zero-padded local sequence in provisional numbers. */
export const PROVISIONAL_SEQ_PAD = 6;

/**
 * Format an offline provisional number (`sync_state.localReceiptSeq` et al.).
 * Sequences past 999,999 widen rather than truncate — uniqueness over shape.
 */
export function formatProvisionalNo(
  deviceCode: DeviceCode,
  localSeq: number,
): string {
  if (!Number.isSafeInteger(localSeq) || localSeq < 1) {
    throw new RangeError(`localSeq must be a positive integer, got ${localSeq}`);
  }
  return `PRV-${deviceCode}-${String(localSeq).padStart(PROVISIONAL_SEQ_PAD, "0")}`;
}

/* -------------------------------------------------------------------------- *
 * Mutation types (catalog shape per sync-decision §4/§6, 03 §1.1)
 * -------------------------------------------------------------------------- */

declare const mutationTypeBrand: unique symbol;

/** Template shape of every mutation type: `'<module>.<verb>'`. */
export type MutationTypeLiteral = `${string}.${string}`;

/**
 * A validated `'<module>.<verb>'` mutation type (e.g. `'master.update'`,
 * `'fees.recordPayment'`). Branded so raw strings cannot leak into the
 * protocol; mint literals through {@link mutationType}.
 *
 * Extensibility: later stages register new types by calling
 * `mutationType('fees.recordPayment')` in their own module (typically in a
 * per-module registry constant next to the `args` schema, keyed by
 * `(type, opSchema)` in `src/features/<module>/schemas.ts`). No consumer of
 * this file needs editing — everything downstream is typed against
 * {@link MutationType}, and per-type dispatch happens in named rebase
 * handlers (`src/server/services/sync/handlers/<type>.ts`).
 */
export type MutationType = MutationTypeLiteral & {
  readonly [mutationTypeBrand]: true;
};

/** lower-camel module, dot, lower-camel verb — e.g. `attendance.markSheet`. */
export const MUTATION_TYPE_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-zA-Z0-9]*$/;

export const MutationTypeSchema = z.custom<MutationType>(
  (value) => typeof value === "string" && MUTATION_TYPE_PATTERN.test(value),
  "Expected a '<module>.<verb>' mutation type",
);

/** Validate-and-brand a mutation type literal. Throws on malformed input. */
export function mutationType(value: MutationTypeLiteral): MutationType {
  return MutationTypeSchema.parse(value);
}

/**
 * Stage-C mutation catalog: the generic category-M mutations (sync-decision
 * §4 M; `master.create` ratified by 07 §0). Classes/sections/batches/subjects
 * structure edits travel AS these generic types with a whitelisted
 * `args.table` discriminator (03 §5 catalog: "OB `master.create` /
 * `master.update` (`classes`)…") — there are no separate `classes.*` wire
 * types. Later stages add e.g. `fees.recordPayment`, `attendance.markSheet`,
 * `marks.enterMarks`, `expenses.createVoucher`, `students.admit` via their
 * own registries (see {@link MutationType}).
 */
export const MUTATION_TYPES = {
  masterCreate: "master.create" as MutationType,
  masterUpdate: "master.update" as MutationType,
} as const satisfies Record<string, MutationType>;

/* -------------------------------------------------------------------------- *
 * Outbox mutation (wire form; client-only fields like `status`/`attempts`
 * stay in Dexie — sync-decision §3.3)
 * -------------------------------------------------------------------------- */

/**
 * One queued mutation as pushed to the server.
 *
 * - `mutationId`: device-local **gap-free monotonic** sequence (Dexie
 *   auto-increment) — the per-device FIFO order and half of the idempotency
 *   key `(deviceId, mutationId)`.
 * - `opSchema`: frozen at capture time, never rewritten client-side (G2);
 *   the server up-converts stale generations.
 * - `args`: opaque here; parsed per `(type, opSchema)` by the rebase handler
 *   with the module's own Zod schema.
 * - `entityIds`: every entity the mutation touches — the parking keys for
 *   poison-chain isolation (client and server compute parking from the same
 *   list) and the per-record sync-status chips.
 * - `enqueuedAt`: capture-time instant from the (untrusted) device clock —
 *   forensic only; ordering never uses it.
 */
export const OutboxMutationSchema = z.object({
  mutationId: z.int().min(1),
  type: MutationTypeSchema,
  opSchema: z.int().min(1),
  hlc: HlcStringSchema,
  args: z.unknown().refine((value) => value !== undefined, "args is required"),
  entityIds: z.array(UuidSchema).min(1),
  enqueuedAt: IsoInstantSchema,
});
export type OutboxMutation = z.infer<typeof OutboxMutationSchema>;

/* -------------------------------------------------------------------------- *
 * Batch / paging / policy constants (sync-decision §5, §6, §8, §9)
 * -------------------------------------------------------------------------- */

/** Push batch cap: ≤ 200 mutations per request (§5). */
export const PUSH_BATCH_MAX_MUTATIONS = 200;
/** Push batch cap: ≤ 800 KB serialized body (§5; Vercel hard cap is 4.5 MB). */
export const PUSH_BATCH_MAX_BYTES = 800 * 1024;
/** Pull/bootstrap page size: `LIMIT 1000` per bucket (§5). */
export const PULL_PAGE_LIMIT = 1000;
/** Offline-work window: auth grace, and the floor for MIN_CLIENT_SCHEMA raises (§7/§8). */
export const OFFLINE_GRACE_DAYS = 14;
/** Cross-device duplicate-payment suspicion window (§6 → `held`). */
export const DUPLICATE_PAYMENT_WINDOW_DAYS = 7;
/** Server keeps up-converters for the last N `opSchema` generations (§8, G2). */
export const OP_SCHEMA_SUPPORTED_GENERATIONS = 2;
/** …retained at least this long before `SYNC_SUPERSEDED` quarantine (§8). */
export const UPCONVERTER_MIN_RETENTION_DAYS = 30;
/**
 * Epoch semantics (§3.1/§5): `institute_sync_counters.epoch` bumps only on
 * destructive maintenance — tombstone compaction of rows deleted at least
 * this many days ago (90), or an operator reset. A client presenting a stale
 * `epoch` must discard its whole mirror and re-bootstrap; `resetBuckets` is
 * the finer-grained variant listing only the tables to drop + re-bootstrap
 * (scope changes bump `sync_scope_versions.scope_version`).
 */
export const TOMBSTONE_COMPACTION_MIN_DAYS = 90;
/** HLC physical drift beyond this → per-mutation `SYNC_CLOCK_SKEW` reject (§9). */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1_000;
/** Transient-failure retry backoff cap (§5): exponential + jitter, ≤ 24 h. */
export const MAX_RETRY_BACKOFF_MS = 24 * 60 * 60 * 1_000;

/* -------------------------------------------------------------------------- *
 * Kill switch / control block (05 §6.4)
 * -------------------------------------------------------------------------- */

export const KILL_SWITCH_LEVELS = [
  "none",
  "pause-sync",
  "freeze-writes",
  "disable-offline",
] as const;
export type KillSwitchLevel = (typeof KILL_SWITCH_LEVELS)[number];

/**
 * Carried on **every** push/pull response, sourced from `client_flags`.
 * No level ever purges the outbox.
 */
export const ControlBlockSchema = z.object({
  killSwitch: z.enum(KILL_SWITCH_LEVELS),
  message: z.string().optional(),
});
export type ControlBlock = z.infer<typeof ControlBlockSchema>;

/* -------------------------------------------------------------------------- *
 * Common request envelope (§8: every sync request carries the version pair)
 * -------------------------------------------------------------------------- */

const syncRequestBaseShape = {
  deviceId: UuidSchema,
  /** `LOCAL_SCHEMA_VERSION` of the client's Dexie store (426 gate, §8). */
  schemaVersion: z.int().min(1),
  /** App build id (= `SW_BUILD`), e.g. `'2026.07.20-3'` (426 gate, §8). */
  clientBuild: z.string().min(1),
};

/* -------------------------------------------------------------------------- *
 * Push (POST /api/v1/sync/push)
 * -------------------------------------------------------------------------- */

function isStrictlyAscendingByMutationId(
  mutations: readonly { mutationId: number }[],
): boolean {
  for (let i = 1; i < mutations.length; i += 1) {
    const prev = mutations[i - 1];
    const curr = mutations[i];
    if (prev === undefined || curr === undefined) return false;
    if (curr.mutationId <= prev.mutationId) return false;
  }
  return true;
}

/**
 * Strict per-device FIFO batch. Mutations must be in strictly ascending
 * `mutationId` order; the server applies in order, answers `skipped` for
 * `id ≤ last_mutation_id` (stored result verbatim), and `409
 * SYNC_SEQUENCE_GAP { expected }` on a gap versus its watermark. Batches are
 * not required to be contiguous with the previous batch (dead-lettered /
 * parked entries leave holes the watermark already covers).
 */
export const PushRequestSchema = z.object({
  ...syncRequestBaseShape,
  mutations: z
    .array(OutboxMutationSchema)
    .min(1)
    .max(PUSH_BATCH_MAX_MUTATIONS)
    .refine(
      isStrictlyAscendingByMutationId,
      "mutations must be strictly ascending by mutationId (per-device FIFO)",
    ),
});
export type PushRequest = z.infer<typeof PushRequestSchema>;

/**
 * Per-mutation result vocabulary (sync-decision §5; also the
 * `sync_mutations.status` ledger vocabulary):
 * `applied` | `skipped` (already applied — idempotent replay) | `held`
 * (persisted, no allocations — G1) | `rejected` (deterministic dead-letter;
 * watermark still advances).
 */
export const PUSH_RESULT_STATUSES = [
  "applied",
  "skipped",
  "held",
  "rejected",
] as const;
export type PushResultStatus = (typeof PUSH_RESULT_STATUSES)[number];

/**
 * Server-assigned values surfaced to the device on ack. Open by design
 * (per-handler); documented conventions:
 * - `receiptNo: string` — official gapless number (`RCP-2026-000891`);
 * - `rowVersions: RowVersionString[]` — cursor values assigned to rows the
 *   mutation touched (strings — see serialization rules);
 * - `sheetId: string` — canonical attendance sheet id after natural-key merge;
 * - `admissionNo`/`rollNo: string` — allocated business numbers.
 */
export const PushEffectsSchema = z.record(z.string(), z.unknown());
export type PushEffects = z.infer<typeof PushEffectsSchema>;

const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;

/** `<PREFIX>_<REASON>` machine code, matching `ErrorCode` in `src/lib/errors.ts`. */
export const WireErrorCodeSchema = z.custom<ErrorCode>(
  (value) => typeof value === "string" && ERROR_CODE_PATTERN.test(value),
  "Expected a '<PREFIX>_<REASON>' error code",
);

export const PushResultErrorSchema = z.object({
  code: WireErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});
export type PushResultError = z.infer<typeof PushResultErrorSchema>;

/**
 * Informational per-field/per-entry LWW loser record (mirrors
 * `sync_conflicts`). Optional on `applied` results: a partially-applied
 * `master.update` still acks `applied` and the client needs no special
 * handling (05 §4.2) — this is observability, not control flow.
 */
export const PushConflictSchema = z.object({
  table: SyncTableNameSchema,
  entityId: UuidSchema,
  field: z.string().optional(),
  losingHlc: HlcStringSchema,
  winningHlc: HlcStringSchema,
});
export type PushConflict = z.infer<typeof PushConflictSchema>;

export const PushResultSchema = z.discriminatedUnion("status", [
  z.object({
    mutationId: z.int().min(1),
    status: z.literal("applied"),
    effects: PushEffectsSchema.optional(),
    conflicts: z.array(PushConflictSchema).optional(),
  }),
  // Already applied: the stored result is returned verbatim — a retried
  // payment gets the SAME receipt number in `effects`.
  z.object({
    mutationId: z.int().min(1),
    status: z.literal("skipped"),
    effects: PushEffectsSchema.optional(),
    conflicts: z.array(PushConflictSchema).optional(),
  }),
  // G1: persisted with no receipt number / no allocation; admin task raised.
  // Counts as delivered — the watermark advances and the outbox prunes it.
  z.object({
    mutationId: z.int().min(1),
    status: z.literal("held"),
    reason: z.string().min(1),
  }),
  // Deterministic reject: dead-lettered both sides, watermark advances,
  // dependents park by entityIds overlap.
  z.object({
    mutationId: z.int().min(1),
    status: z.literal("rejected"),
    error: PushResultErrorSchema,
  }),
]);
export type PushResult = z.infer<typeof PushResultSchema>;

export const PushResponseSchema = z.object({
  /** Server watermark after this batch; prunes the outbox (entries ≤ ack). */
  lastMutationId: z.int().min(0),
  /** Version-gate echo (§8) — evaluated by the client on every response. */
  minSchemaVersion: z.int().min(1),
  minClientBuild: z.string().min(1),
  results: z.array(PushResultSchema),
  control: ControlBlockSchema,
});
export type PushResponse = z.infer<typeof PushResponseSchema>;

/** Known `held` reasons (`results[].reason`); open set, string-typed. */
export const HELD_REASONS = {
  FEE_POSSIBLE_DUPLICATE: "FEE_POSSIBLE_DUPLICATE",
} as const;

/* -------------------------------------------------------------------------- *
 * Pull (POST /api/v1/sync/pull)
 * -------------------------------------------------------------------------- */

export const PullRequestSchema = z.object({
  ...syncRequestBaseShape,
  /** Last `row_version` seen (`"0"` before first delta after bootstrap). */
  cursor: RowVersionStringSchema,
  scopeVersion: z.int().min(1),
  epoch: z.int().min(1),
  /** Optional page-size hint; the server caps at {@link PULL_PAGE_LIMIT}. */
  limit: z.int().min(1).max(PULL_PAGE_LIMIT).optional(),
});
export type PullRequest = z.infer<typeof PullRequestSchema>;

/**
 * A full row image, snake_case per Postgres `@@map` (upserted into Dexie
 * verbatim). Every synced table carries `id`/`institute_id`/`version`/
 * `row_version`/`hlc` (§3.1); `deleted_at` exists only on soft-delete tables
 * (attendance is corrected in place and has none — 02 §5), so a **tombstone
 * is a row image with `deleted_at` set**, shipped through pull like any
 * change; there is no separate delete op. `field_hlc` rides on category-M
 * tables only. All other columns pass through untyped (money as paisa
 * strings, civil dates as `'YYYY-MM-DD'`, instants as ISO 8601).
 */
export const SyncRowSchema = z.looseObject({
  id: UuidSchema,
  institute_id: UuidSchema,
  version: z.int().min(1),
  row_version: RowVersionStringSchema,
  hlc: HlcStringSchema,
  deleted_at: IsoInstantSchema.nullable().optional(),
  field_hlc: z.record(z.string(), HlcStringSchema).optional(),
});
export type SyncRow = z.infer<typeof SyncRowSchema>;

export const PullResponseSchema = z.object({
  /** New cursor to persist atomically with the applied page. */
  cursor: RowVersionStringSchema,
  hasMore: z.boolean(),
  scopeVersion: z.int().min(1),
  epoch: z.int().min(1),
  /**
   * Tables to drop and re-bootstrap (client `scopeVersion` was stale). A
   * stale client `epoch` instead triggers a FULL re-bootstrap of every
   * bucket. Empty array in the steady state.
   */
  resetBuckets: z.array(SyncTableNameSchema),
  /** Push watermark echo — prunes outbox entries ≤ this id. */
  lastMutationId: z.int().min(0),
  /** Row images keyed by table name; own writes come back in canonical form. */
  changes: z.record(SyncTableNameSchema, z.array(SyncRowSchema)),
  /** Server wall clock at response time (drift hints, "as of" badges). */
  serverTime: IsoInstantSchema,
  control: ControlBlockSchema,
});
export type PullResponse = z.infer<typeof PullResponseSchema>;

/* -------------------------------------------------------------------------- *
 * Bootstrap (POST /api/v1/sync/bootstrap) — sync-decision §5, G3
 * -------------------------------------------------------------------------- */

/**
 * Chunked per-table snapshot for first login, epoch bump, or scope reset.
 * Buckets are role-computed server-side; requesting a table outside the
 * caller's buckets is a deterministic 403. Pages are fetched per table until
 * `hasMore` is false; each page applies in one Dexie transaction.
 */
export const BootstrapRequestSchema = z.object({
  ...syncRequestBaseShape,
  table: SyncTableNameSchema,
  /** Zero-based page index. */
  page: z.int().min(0),
});
export type BootstrapRequest = z.infer<typeof BootstrapRequestSchema>;

export const BootstrapResponseSchema = z.object({
  table: SyncTableNameSchema,
  page: z.int().min(0),
  rows: z.array(SyncRowSchema),
  hasMore: z.boolean(),
  /**
   * The `institute_sync_counters.last_version` captured when the snapshot
   * began — becomes `sync_state.cursor` once every bucket finishes, so delta
   * pulls resume without a gap.
   */
  startCursor: RowVersionStringSchema,
  scopeVersion: z.int().min(1),
  epoch: z.int().min(1),
  serverTime: IsoInstantSchema,
});
export type BootstrapResponse = z.infer<typeof BootstrapResponseSchema>;

/* -------------------------------------------------------------------------- *
 * Register device (POST /api/v1/sync/register-device) — §5, §7
 * -------------------------------------------------------------------------- */

export const RegisterDeviceRequestSchema = z.object({
  /** Free-form platform descriptor, e.g. `'android-installed'`, `'ios-safari'`. */
  platform: z.string().min(1),
  clientBuild: z.string().min(1),
  schemaVersion: z.int().min(1),
  /** Optional human label for the admin device dashboard. */
  deviceName: z.string().min(1).max(120).optional(),
});
export type RegisterDeviceRequest = z.infer<typeof RegisterDeviceRequestSchema>;

export const RegisterDeviceResponseSchema = z.object({
  deviceId: UuidV7Schema,
  /** Prefixes provisional numbers (`PRV-{deviceCode}-…`) and client HLCs. */
  deviceCode: DeviceCodeSchema,
  scopeVersion: z.int().min(1),
  epoch: z.int().min(1),
  /** Initial version-gate value (`MIN_CLIENT_SCHEMA`). */
  minSchemaVersion: z.int().min(1),
});
export type RegisterDeviceResponse = z.infer<
  typeof RegisterDeviceResponseSchema
>;

/* -------------------------------------------------------------------------- *
 * SYNC_* error codes (§9) and transport error details
 * -------------------------------------------------------------------------- */

/**
 * Registry of protocol error codes (the `SYNC_` prefix is reserved for this
 * file — `src/lib/errors.ts`). Transport-level codes ride the ADR-9
 * `ErrorEnvelope`; mutation-level codes appear inside
 * `results[].error`/`sync_dead_letters.error_code`.
 */
export const SYNC_ERROR_CODES = {
  /** 409 — push `mutationId` skipped past the watermark; resend from `expected`. */
  SEQUENCE_GAP: "SYNC_SEQUENCE_GAP",
  /** Per-mutation — HLC physical drift > 24 h; "fix device clock". */
  CLOCK_SKEW: "SYNC_CLOCK_SKEW",
  /** Per-mutation — `opSchema` older than the supported generations (G2). */
  SUPERSEDED: "SYNC_SUPERSEDED",
  /** 426 — client below `MIN_CLIENT_SCHEMA`/`minClientBuild` (§8 gate). */
  UPGRADE_REQUIRED: "SYNC_UPGRADE_REQUIRED",
  /** 401 — `sync_devices.revoked_at` set; client purges local data. */
  DEVICE_REVOKED: "SYNC_DEVICE_REVOKED",
} as const satisfies Record<string, ErrorCode>;

export type SyncErrorCode =
  (typeof SYNC_ERROR_CODES)[keyof typeof SYNC_ERROR_CODES];

/** HTTP statuses for the transport-level codes (others are per-mutation). */
export const SYNC_ERROR_HTTP_STATUS = {
  SYNC_SEQUENCE_GAP: 409,
  SYNC_UPGRADE_REQUIRED: 426,
  SYNC_DEVICE_REVOKED: 401,
} as const satisfies Partial<Record<SyncErrorCode, number>>;

/**
 * `error.details` of the 409 `SYNC_SEQUENCE_GAP` envelope: the next
 * `mutationId` the server expects; the client resends from it.
 */
export const SequenceGapDetailsSchema = z.object({
  expected: z.int().min(1),
});
export type SequenceGapDetails = z.infer<typeof SequenceGapDetailsSchema>;

/**
 * `error.details` of the 426 `SYNC_UPGRADE_REQUIRED` envelope. On receipt the
 * client freezes NEW writes (outbox intact), forces the SW update cycle,
 * migrates Dexie, then pushes the frozen queue (§8).
 */
export const UpgradeRequiredDetailsSchema = z.object({
  minSchemaVersion: z.int().min(1),
  minClientBuild: z.string().min(1).optional(),
  upgradeUrl: z.url().optional(),
});
export type UpgradeRequiredDetails = z.infer<
  typeof UpgradeRequiredDetailsSchema
>;
