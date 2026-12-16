import { z } from "zod";

import { AppError, forbiddenError, validationError } from "@/lib/errors";
import { hasPermission, type Permission, type Role } from "@/lib/permissions";
import type { TenantTransaction } from "@/server/db/rls";
import {
  civilToDbDate,
  resolveMasterTableConfig,
  type MasterTableConfig,
} from "@/server/services/sync/handlers/master-tables/registry";

/**
 * Shared plumbing for the generic `master.create` / `master.update` rebase
 * handlers: whitelist resolution, authz, field validation, FK existence and
 * live-row duplicate checks. All failures throw `AppError` with deterministic
 * codes — the push core turns them into `rejected` dead letters.
 */

/** Structural Prisma delegate (dynamic per-table dispatch, no `any`). */
export interface MasterDelegate {
  findFirst(args: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

export function masterDelegate(
  tx: TenantTransaction,
  delegate: string,
): MasterDelegate {
  const candidate = (tx as unknown as Record<string, MasterDelegate | undefined>)[
    delegate
  ];
  if (candidate === undefined) {
    throw new AppError(
      "INT_SYNC_DELEGATE_MISSING",
      `Prisma delegate '${delegate}' not found — the master-tables config ` +
        "is out of sync with the Prisma schema.",
      500,
    );
  }
  return candidate;
}

/** Resolve the `args.table` discriminator against the whitelist. */
export function requireMasterTable(table: string): MasterTableConfig {
  const config = resolveMasterTableConfig(table);
  if (config === undefined) {
    throw new AppError(
      "VAL_TABLE_NOT_WHITELISTED",
      `Table '${table}' is not writable through master.* mutations.`,
      400,
    );
  }
  return config;
}

/** Re-verify authz against CURRENT permissions (sync-decision §5/§7). */
export function assertMasterPermission(role: Role, permission: Permission): void {
  if (!hasPermission(role, permission)) throw forbiddenError();
}

/** Parse mutation args; Zod failure → deterministic `VAL_INVALID_INPUT`. */
export function parseMutationArgs<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args);
  if (!result.success) throw validationError(result.error);
  return result.data;
}

export interface ValidatedFields {
  /**
   * Wire-shaped values (snake_case keys) — audit payloads, conflict values.
   * Sensitive fields appear REDACTED here (never plaintext PII).
   */
  wire: Record<string, unknown>;
  /** Prisma-shaped values (mapped names, civil dates converted, PII derived). */
  prisma: Record<string, unknown>;
  /**
   * Wire column → the Prisma fields it wrote (one for plain fields, several
   * for `sensitive` fields, e.g. `b_form_cnic → [bFormEnc, cnicHash]`).
   * `master.update` uses this to apply ALL derived columns of a winning field.
   */
  prismaFieldsByColumn: Record<string, readonly string[]>;
}

/**
 * Validate a wire field bag against the table's whitelist. Unknown keys,
 * create-only keys in updates, missing required keys in creates and any
 * per-field schema failure are deterministic rejects.
 */
export function validateMasterFields(
  config: MasterTableConfig,
  data: Record<string, unknown>,
  mode: "create" | "update",
): ValidatedFields {
  const wire: Record<string, unknown> = {};
  const prisma: Record<string, unknown> = {};
  const prismaFieldsByColumn: Record<string, readonly string[]> = {};

  for (const [column, value] of Object.entries(data)) {
    const field = config.fields[column];
    if (field === undefined) {
      throw new AppError(
        "VAL_FIELD_NOT_WHITELISTED",
        `Field '${column}' is not writable on '${config.table}'.`,
        400,
      );
    }
    if (mode === "update" && field.createOnly === true) {
      throw new AppError(
        "VAL_FIELD_IMMUTABLE",
        `Field '${column}' on '${config.table}' can only be set at creation.`,
        400,
      );
    }
    const parsed = field.schema.safeParse(value);
    if (!parsed.success) throw validationError(parsed.error);
    if (field.sensitive !== undefined) {
      // PII: derive the at-rest columns; only the redacted form is wire-safe.
      const derived = field.sensitive.toColumns(parsed.data as string);
      wire[column] = field.sensitive.redact(parsed.data as string);
      Object.assign(prisma, derived);
      prismaFieldsByColumn[column] = Object.keys(derived);
    } else {
      wire[column] = parsed.data;
      prisma[field.field] =
        field.civilDate === true
          ? civilToDbDate(parsed.data as string)
          : parsed.data;
      prismaFieldsByColumn[column] = [field.field];
    }
  }

  if (mode === "create") {
    for (const [column, field] of Object.entries(config.fields)) {
      if (field.required === true && wire[column] === undefined) {
        throw new AppError(
          "VAL_INVALID_INPUT",
          `Field '${column}' is required to create a '${config.table}' row.`,
          400,
        );
      }
    }
  }

  return { wire, prisma, prismaFieldsByColumn };
}

/** FK existence checks for whitelisted reference fields present in `wire`. */
export async function assertMasterReferences(
  tx: TenantTransaction,
  config: MasterTableConfig,
  wire: Record<string, unknown>,
): Promise<void> {
  for (const [column, field] of Object.entries(config.fields)) {
    const ref = field.references;
    const value = wire[column];
    if (ref === undefined || value === undefined) continue;
    const found = await masterDelegate(tx, ref.delegate).findFirst({
      where: { id: value },
      select: { id: true },
    });
    if (found === null) {
      throw new AppError(
        ref.notFoundCode,
        `Referenced ${ref.label} does not exist.`,
        404,
      );
    }
  }
}

/**
 * Live-row duplicate guard mirroring the partial unique indexes. `values`
 * must contain the PRISMA value for every `uniqueBy` column (fall back to
 * the current row for unchanged columns on update). The database constraint
 * remains the backstop for the read-then-write race.
 */
export async function assertMasterUnique(
  tx: TenantTransaction,
  config: MasterTableConfig,
  values: Record<string, unknown>,
  excludeId?: string,
): Promise<void> {
  const unique = config.uniqueBy;
  if (unique === undefined) return;

  const where: Record<string, unknown> = {};
  for (const column of unique.columns) {
    const field = config.fields[column];
    if (field === undefined) continue;
    const value = values[field.field];
    if (value === undefined) return; // nullable unique member — no guard
    where[field.field] = value;
  }
  if (excludeId !== undefined) where["id"] = { not: excludeId };

  const duplicate = await masterDelegate(tx, config.delegate).findFirst({
    where,
    select: { id: true },
  });
  if (duplicate !== null) {
    throw new AppError(
      unique.code,
      `A ${config.entity} with the same ${unique.columns.join("+")} already exists.`,
      409,
    );
  }
}
