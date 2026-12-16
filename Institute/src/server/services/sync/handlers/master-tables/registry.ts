import type { z } from "zod";

import type { ErrorCode } from "@/lib/errors";
import type { Permission } from "@/lib/permissions";

/**
 * Master-table CONTRIBUTION registry for the generic category-M mutations
 * (sync-decision §4/§6: `master.create`/`master.update` carry an
 * `args.table` discriminator restricted to the registered map; 03 §5
 * catalog rows).
 *
 * ## How module agents contribute (the module-kit contract)
 *
 * Each module ships its own contribution file next to this one —
 * `handlers/master-tables/<module>.ts` — that calls
 * {@link registerMasterTableConfig} once per table it owns, then adds ONE
 * side-effect import line for that file to
 * `src/server/services/sync/handlers/index.ts` (the only shared-file touch;
 * trivially mergeable). Never edit another module's contribution file and
 * never re-register a table someone else owns — duplicates throw at import
 * time.
 *
 * The generic handlers (`master-create.ts`/`master-update.ts`) are dispatch
 * machinery and need no changes when tables are added.
 *
 * Field keys are WIRE names (snake_case, identical to the Postgres columns
 * and the Dexie mirror); `field` is the Prisma field name. Anything not
 * registered here is rejected — `master.*` can never write a column the map
 * does not name (sync columns, audit columns and FKs-of-record are stamped
 * by the handlers, never by client args).
 *
 * The client half of a contribution is `registerMasterTable(<table>)` from
 * `src/offline/register.ts` in the module's `mutations.offline.ts`.
 */

export interface MasterFieldConfig {
  /**
   * Prisma field name (`level_order` → `levelOrder`). For {@link sensitive}
   * fields this names the PRIMARY derived column (typically the blind index,
   * e.g. `cnicHash`) — it is what `uniqueBy` duplicate guards compare.
   */
  field: string;
  /** Zod schema for the wire value. */
  schema: z.ZodType;
  /** Civil `'YYYY-MM-DD'` string on the wire → `@db.Date` column. */
  civilDate?: boolean;
  /** Field may only be set at create time (structural FKs). */
  createOnly?: boolean;
  /** Field must be present in `master.create` args. */
  required?: boolean;
  /** FK existence check at rebase: Prisma delegate the id must exist in. */
  references?: { delegate: string; notFoundCode: ErrorCode; label: string };
  /**
   * Sensitive-at-rest field (04 §6.7): the parsed wire value (plaintext CNIC,
   * phone) expands into DERIVED Prisma columns — ciphertext envelope, blind
   * index, display suffix — via `toColumns`, and is `redact`ed before it can
   * enter audit payloads or `sync_conflicts.losing_value`. The wire column
   * name stays the logical field key for `field_hlc` per-field LWW.
   */
  sensitive?: {
    /** Plaintext → full Prisma column bag (e.g. `{ cnicEnc, cnicHash }`). */
    toColumns(value: string): Record<string, unknown>;
    /** Wire-safe representation for audits/conflicts (mask, hash, last-4). */
    redact(value: string): unknown;
  };
}

export interface MasterTableConfig {
  /** Wire/Postgres table name (the `args.table` discriminator). */
  table: string;
  /** Prisma delegate property on the tenant client. */
  delegate: string;
  /** ADR-4 audit naming: `<module>.<entity>.<verb>`. */
  module: string;
  entity: string;
  createPermission: Permission;
  updatePermission: Permission;
  notFoundCode: ErrorCode;
  /** Table carries `field_hlc` (FHLC pack, 02) → per-field LWW. */
  hasFieldHlc: boolean;
  /**
   * Table carries `deleted_at` (SOFT pack). Defaults to `true`; append-only
   * tables (e.g. `teacher_salary_revisions`) set `false` so the create-path
   * idempotency probe skips the tombstone escape hatch.
   */
  softDelete?: boolean;
  fields: Record<string, MasterFieldConfig>;
  /**
   * Live-row duplicate guard (mirrors the partial unique indexes so honest
   * duplicates reject with a domain code instead of a raw 23505): wire
   * columns that must be unique together per institute.
   */
  uniqueBy?: { columns: readonly string[]; code: ErrorCode };
}

const registry = new Map<string, MasterTableConfig>();

/**
 * Register a table for the generic `master.create`/`master.update` pair.
 * Called once per table from a module's contribution file
 * (`handlers/master-tables/<module>.ts`). Duplicate = programming error.
 */
export function registerMasterTableConfig(
  table: string,
  config: Omit<MasterTableConfig, "table">,
): MasterTableConfig {
  if (registry.has(table)) {
    throw new Error(`Master-table config already registered for '${table}'`);
  }
  const stored: MasterTableConfig = { table, ...config };
  registry.set(table, stored);
  return stored;
}

/** Resolve the `args.table` discriminator; `undefined` when not registered. */
export function resolveMasterTableConfig(
  table: string,
): MasterTableConfig | undefined {
  return registry.get(table);
}

/** Registered wire table names (diagnostics + tests). */
export function registeredMasterTables(): string[] {
  return [...registry.keys()];
}

/** Wire civil-date string → UTC-midnight Date for a `@db.Date` column. */
export function civilToDbDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}
