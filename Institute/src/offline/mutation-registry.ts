import type { Transaction } from "dexie";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import {
  MUTATION_TYPES,
  SyncTableNameSchema,
  UuidSchema,
  UuidV7Schema,
  type HlcString,
  type MutationType,
} from "@/lib/sync-protocol";
import {
  MIRROR_TABLE_NAMES,
  type MirrorRow,
  type MirrorTableName,
} from "@/offline/db";

/**
 * Client mutation registry — the enqueue-side counterpart of the server's
 * named rebase handlers (`src/server/services/sync/handlers/`). Every
 * offline-capable mutation type registers here with:
 *
 * - `argsSchema` — the schema-valid-only enqueue rule (ADR-9: enqueue is a
 *   boundary); invalid args never enter the outbox.
 * - `opSchema` — the CURRENT generation stamped onto new outbox entries
 *   (frozen at capture; never rewritten — graft G2).
 * - `optimisticApply` — the default optimistic mirror write (`_pending`
 *   rows, 05 §5.3) used when the caller passes no bespoke callback.
 *
 * Extension mechanism: later stages call {@link registerMutation} from their
 * own module (e.g. the fees feature registers `fees.recordPayment` next to
 * its `schemas.ts`) — no consumer of this file needs editing. Stage C ships
 * the generic category-M pair `master.create`/`master.update`; the classes
 * family (classes/sections/batches/subjects) travels AS these generic types
 * with a whitelisted `args.table` discriminator (03 §5) — there are no
 * separate `classes.*` wire types.
 */

/* -------------------------------------------------------------------------- *
 * Registry core
 * -------------------------------------------------------------------------- */

/** Context handed to optimistic appliers (values also stored on the entry). */
export interface OptimisticContext {
  hlc: HlcString;
  enqueuedAt: string;
}

/** Author-facing registration shape (typed args). */
export interface MutationRegistration<Args> {
  type: MutationType;
  /** Current op-schema generation for NEW captures of this type (≥ 1). */
  opSchema: number;
  argsSchema: z.ZodType<Args>;
  optimisticApply(
    tx: Transaction,
    args: Args,
    ctx: OptimisticContext,
  ): Promise<void> | void;
}

/** Stored, erased shape — args flow through `parseArgs` before dispatch. */
export interface RegisteredMutation {
  readonly type: MutationType;
  readonly opSchema: number;
  /** Validates and returns the args. Throws `z.ZodError` on bad input. */
  parseArgs(args: unknown): unknown;
  optimisticApply(
    tx: Transaction,
    args: unknown,
    ctx: OptimisticContext,
  ): Promise<void> | void;
}

const registry = new Map<MutationType, RegisteredMutation>();

/** Register a mutation type. Throws on duplicates or a bad opSchema. */
export function registerMutation<Args>(
  registration: MutationRegistration<Args>,
): RegisteredMutation {
  if (
    !Number.isSafeInteger(registration.opSchema) ||
    registration.opSchema < 1
  ) {
    throw new AppError(
      "SYNC_INVALID_REGISTRATION",
      `opSchema for '${registration.type}' must be a positive integer.`,
      500,
    );
  }
  if (registry.has(registration.type)) {
    throw new AppError(
      "SYNC_MUTATION_TYPE_TAKEN",
      `Mutation type '${registration.type}' is already registered.`,
      500,
    );
  }
  const stored: RegisteredMutation = {
    type: registration.type,
    opSchema: registration.opSchema,
    parseArgs: (args) => registration.argsSchema.parse(args),
    // Safe: enqueue always routes args through parseArgs first.
    optimisticApply: (tx, args, ctx) =>
      registration.optimisticApply(tx, args as Args, ctx),
  };
  registry.set(registration.type, stored);
  return stored;
}

export function getRegisteredMutation(
  type: MutationType,
): RegisteredMutation | undefined {
  return registry.get(type);
}

export function registeredMutationTypes(): MutationType[] {
  return [...registry.keys()];
}

/* -------------------------------------------------------------------------- *
 * Category-M whitelist (sync-decision §4: "whitelisted table+field map")
 * -------------------------------------------------------------------------- */

/**
 * Server-owned / infra fields that client args may never carry — the server
 * assigns them at rebase (§3.1) and the `_pending`/`_hlc` markers are local.
 */
export const SERVER_OWNED_ROW_FIELDS = [
  "institute_id",
  "version",
  "row_version",
  "hlc",
  "field_hlc",
  "deleted_at",
  "_pending",
  "_hlc",
] as const;

const SERVER_OWNED_SET: ReadonlySet<string> = new Set(SERVER_OWNED_ROW_FIELDS);

function hasNoServerOwnedFields(record: Record<string, unknown>): boolean {
  return Object.keys(record).every((key) => !SERVER_OWNED_SET.has(key));
}

/** Stage-C whitelist: the classes-family structure tables (03 §5 catalog). */
export const STAGE_C_MASTER_TABLES = [
  "classes",
  "sections",
  "batches",
  "subjects",
] as const satisfies readonly MirrorTableName[];

const masterTables = new Set<string>();

/**
 * Whitelist a mirror table for the generic `master.create`/`master.update`
 * mutations. Later stages extend from their own modules (e.g. the students
 * feature adds `students`/`guardians` per the sync-decision §4 M list).
 */
export function registerMasterTable(table: MirrorTableName): void {
  SyncTableNameSchema.parse(table);
  if (!(MIRROR_TABLE_NAMES as readonly string[]).includes(table)) {
    throw new AppError(
      "SYNC_INVALID_REGISTRATION",
      `'${table}' is not a mirror table and cannot join the master whitelist.`,
      500,
    );
  }
  masterTables.add(table);
}

export function isMasterTableWhitelisted(table: string): boolean {
  return masterTables.has(table);
}

export function masterTableWhitelist(): string[] {
  return [...masterTables];
}

for (const table of STAGE_C_MASTER_TABLES) {
  registerMasterTable(table);
}

/* -------------------------------------------------------------------------- *
 * master.create / master.update (generic category-M pair; opSchema gen 1)
 * -------------------------------------------------------------------------- */

export const MASTER_OP_SCHEMA = 1;

const RowRecordSchema = z.record(z.string(), z.unknown());

export const MasterCreateArgsSchema = z.object({
  table: SyncTableNameSchema.refine(isMasterTableWhitelisted, {
    message: "table is not whitelisted for master mutations",
  }),
  /**
   * Client-minted UUIDv7 primary key (ADR-3), top-level like
   * `master.update`'s `id` — the exact wire shape the server rebase handler
   * (`handlers/master-create.ts`) parses.
   */
  id: UuidV7Schema,
  /** Domain columns only (snake_case) — the server-whitelisted field bag. */
  data: RowRecordSchema.refine(
    (data) => !("id" in data) && hasNoServerOwnedFields(data),
    {
      message:
        "data must not carry id, server-owned or local marker fields",
    },
  ),
});
export type MasterCreateArgs = z.infer<typeof MasterCreateArgsSchema>;

export const MasterUpdateArgsSchema = z.object({
  table: SyncTableNameSchema.refine(isMasterTableWhitelisted, {
    message: "table is not whitelisted for master mutations",
  }),
  id: UuidSchema,
  /** Optimistic fast-path target (sync-decision §6 M). */
  baseVersion: z.int().min(1),
  /** Field-level LWW payload: only the fields this edit touched. */
  changedFields: RowRecordSchema.refine(
    (fields) => Object.keys(fields).length > 0,
    { message: "changedFields must contain at least one field" },
  ).refine((fields) => !("id" in fields) && hasNoServerOwnedFields(fields), {
    message:
      "changedFields must not carry id, server-owned or local marker fields",
  }),
});
export type MasterUpdateArgs = z.infer<typeof MasterUpdateArgsSchema>;

async function applyMasterCreate(
  tx: Transaction,
  args: MasterCreateArgs,
  ctx: OptimisticContext,
): Promise<void> {
  await tx
    .table<MirrorRow, string>(args.table)
    .put({ ...args.data, id: args.id, _pending: true, _hlc: ctx.hlc });
}

async function applyMasterUpdate(
  tx: Transaction,
  args: MasterUpdateArgs,
  ctx: OptimisticContext,
): Promise<void> {
  const table = tx.table<MirrorRow, string>(args.table);
  const existing = await table.get(args.id);
  await table.put({
    ...(existing ?? { id: args.id }),
    ...args.changedFields,
    id: args.id,
    _pending: true,
    _hlc: ctx.hlc,
  });
}

registerMutation({
  type: MUTATION_TYPES.masterCreate,
  opSchema: MASTER_OP_SCHEMA,
  argsSchema: MasterCreateArgsSchema,
  optimisticApply: applyMasterCreate,
});

registerMutation({
  type: MUTATION_TYPES.masterUpdate,
  opSchema: MASTER_OP_SCHEMA,
  argsSchema: MasterUpdateArgsSchema,
  optimisticApply: applyMasterUpdate,
});
