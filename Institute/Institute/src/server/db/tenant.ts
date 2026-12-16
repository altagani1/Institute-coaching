import { Prisma, type PrismaClient } from "@prisma/client";

import { AppError } from "@/lib/errors";
import type { Role } from "@/lib/permissions";

/**
 * Tenant-scoped Prisma client (ADR-2 layer 1, 02 §15.2).
 *
 * Every model operation issued through a tenant client is rewritten so it can
 * only see or touch rows of `ctx.instituteId`:
 *
 * - **Tenant filter injection** — `institute_id = ctx.instituteId` is added to
 *   the top-level `where` of every read/update/delete and to the `data` of
 *   every create. The model list is DERIVED from the Prisma runtime datamodel
 *   (`Prisma.dmmf.datamodel.models`, every model with an `instituteId`
 *   field) — never a hand-list, so new tables are covered on generation.
 * - **Soft-delete default** (ADR-6) — reads on models carrying `deletedAt`
 *   get `deletedAt: null` unless the caller's top-level `where` mentions
 *   `deletedAt` itself. ESCAPE HATCH (the documented mechanism): reference
 *   `deletedAt` explicitly in the where clause — `{ deletedAt: {} }` reads
 *   live + deleted rows, `{ deletedAt: { not: null } }` reads only deleted
 *   rows (admin/restore surfaces). There is no separate client method.
 * - **Cross-tenant write guard** — an explicit `instituteId` in `where`/`data`
 *   that is not exactly `ctx.instituteId` throws `TENANT_MISMATCH`.
 *
 * Scope limits (covered by RLS, ADR-2 layer 2): nested relation writes and
 * relation sub-filters are not rewritten — Postgres policies are the backstop
 * for those. NOTE: under the production `app_runtime` role RLS denies by
 * default, so tenant clients must run inside `withTenantTransaction` (rls.ts),
 * which sets the `app.institute_id` GUC; a bare tenant-client query outside a
 * transaction yields zero rows in production by construction.
 */

export interface TenantContext {
  instituteId: string;
  userId: string;
  role: Role;
  requestId: string;
  /** Impersonation / adopted-outbox attribution (ADR-2, ADR-6). */
  onBehalfOf?: string;
}

// ---------------------------------------------------------------------------
// Model lists — derived from the runtime datamodel (no hand-list, ADR-2).
// ---------------------------------------------------------------------------

function modelsWithField(field: string): ReadonlySet<string> {
  return new Set(
    Prisma.dmmf.datamodel.models
      .filter((m) => m.fields.some((f) => f.kind === "scalar" && f.name === field))
      .map((m) => m.name),
  );
}

/** Models carrying `instituteId` (81 of 84 at baseline). */
export const TENANT_MODELS: ReadonlySet<string> = modelsWithField("instituteId");

/** SOFT-pack models: default reads exclude `deleted_at IS NOT NULL` (ADR-6). */
export const SOFT_DELETE_MODELS: ReadonlySet<string> = modelsWithField("deletedAt");

/**
 * Models without `institute_id` that a tenant client may still touch
 * (02 §15.2: "explicitly allowlisted (platform + sync tables)"). Institute is
 * NOT here — it is special-cased below (its tenant key is `id`). Anything
 * else without `instituteId` throws `TENANT_UNSCOPED_MODEL` at development
 * time, forcing a conscious decision when a new platform table appears.
 *
 * - AcademyGroup: platform-only; RLS gives tenant contexts zero rows.
 * - SyncScopeVersion: user-keyed sync bookkeeping (02 §11); scoping is
 *   enforced by the sync services via userId.
 */
const NON_TENANT_ALLOWLIST: ReadonlySet<string> = new Set([
  "AcademyGroup",
  "SyncScopeVersion",
]);

// ---------------------------------------------------------------------------
// Operation classification
// ---------------------------------------------------------------------------

const READ_OPS: ReadonlySet<string> = new Set([
  "findMany",
  "findFirst",
  "findFirstOrThrow",
  "findUnique",
  "findUniqueOrThrow",
  "count",
  "aggregate",
  "groupBy",
]);

/** Mutations whose row targeting happens through `where`. */
const WHERE_WRITE_OPS: ReadonlySet<string> = new Set([
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
  "upsert",
]);

const CREATE_OPS: ReadonlySet<string> = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
]);

/** Institute rows are only ever minted/removed by the platform DAL (ADR-2). */
const INSTITUTE_FORBIDDEN_OPS: ReadonlySet<string> = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "delete",
  "deleteMany",
  "upsert",
]);

type QueryArgs = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function tenantMismatch(model: string, detail: string): AppError {
  return new AppError(
    "TENANT_MISMATCH",
    `Cross-tenant access rejected on ${model}: ${detail}`,
    403,
  );
}

// ---------------------------------------------------------------------------
// Pure arg rewriting (exported for unit tests)
// ---------------------------------------------------------------------------

function asRecord(value: unknown, model: string, key: string): QueryArgs {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw tenantMismatch(model, `unexpected non-object '${key}' argument`);
  }
  return value as QueryArgs;
}

/**
 * Merge `field = expected` into a where clause; an existing value must be the
 * literal expected string (filter objects like `{ in: [...] }` are rejected —
 * a tenant context has exactly one institute).
 */
function scopeWhere(
  model: string,
  where: unknown,
  field: string,
  expected: string,
): QueryArgs {
  const scoped = { ...asRecord(where, model, "where") };
  const existing = scoped[field];
  if (existing !== undefined && existing !== expected) {
    throw tenantMismatch(
      model,
      `where.${field} must be the tenant context's institute id`,
    );
  }
  scoped[field] = expected;
  return scoped;
}

/** Default `deletedAt: null` unless the caller mentioned `deletedAt` itself. */
function applySoftDeleteDefault(model: string, where: unknown): QueryArgs {
  const scoped = { ...asRecord(where, model, "where") };
  const mentionsDeletedAt =
    Object.prototype.hasOwnProperty.call(scoped, "deletedAt") &&
    scoped["deletedAt"] !== undefined;
  if (!mentionsDeletedAt) scoped["deletedAt"] = null;
  return scoped;
}

/**
 * Validate/inject the tenant key in create data. When the caller used the
 * relation form (`institute: { connect: { id } }`) the connect id must match
 * and no scalar is injected (Prisma forbids mixing relation + scalar FK).
 */
function scopeCreateData(model: string, data: unknown, expected: string): QueryArgs {
  const scoped = { ...asRecord(data, model, "data") };

  const relation = scoped["institute"];
  if (relation !== undefined) {
    const connectId =
      typeof relation === "object" && relation !== null
        ? (
            (relation as { connect?: { id?: unknown } }).connect ?? {
              id: undefined,
            }
          ).id
        : undefined;
    if (connectId !== expected) {
      throw tenantMismatch(
        model,
        "data.institute must be { connect: { id: <tenant institute id> } }",
      );
    }
    return scoped;
  }

  const existing = scoped["instituteId"];
  if (existing !== undefined && existing !== expected) {
    throw tenantMismatch(model, "data.instituteId does not match the tenant context");
  }
  scoped["instituteId"] = expected;
  return scoped;
}

/** Update payloads must never move a row across tenants. */
function assertNoTenantReassignment(
  model: string,
  data: unknown,
  expected: string,
): void {
  if (typeof data !== "object" || data === null) return;
  const record = data as QueryArgs;
  const scalar = record["instituteId"];
  if (scalar !== undefined) {
    // `{ instituteId: value }` or `{ instituteId: { set: value } }`
    const target =
      typeof scalar === "object" && scalar !== null
        ? (scalar as { set?: unknown }).set
        : scalar;
    if (target !== undefined && target !== expected) {
      throw tenantMismatch(model, "updates may not move a row across tenants");
    }
  }
  if (record["institute"] !== undefined) {
    throw tenantMismatch(model, "updates may not reassign the institute relation");
  }
}

/**
 * Rewrite one operation's args for the tenant context. Pure — exported so
 * unit tests can exercise the matrix without a database.
 */
export function scopeQueryArgs(
  model: string,
  operation: string,
  args: QueryArgs,
  ctx: TenantContext,
): QueryArgs {
  // -- Platform/sync models ---------------------------------------------------
  if (model === "Institute") {
    if (INSTITUTE_FORBIDDEN_OPS.has(operation)) {
      throw tenantMismatch(
        model,
        "institutes are created/removed by the platform DAL only",
      );
    }
    // The tenant key IS the id column (mirrors the RLS policy).
    const next: QueryArgs = { ...args };
    next["where"] = scopeWhere(model, next["where"], "id", ctx.instituteId);
    return next;
  }

  if (!TENANT_MODELS.has(model)) {
    if (NON_TENANT_ALLOWLIST.has(model)) return args;
    throw new AppError(
      "TENANT_UNSCOPED_MODEL",
      `Model ${model} carries no institute_id and is not allowlisted for ` +
        "tenant-context access (02 §15.2). Use the platform DAL or extend the allowlist.",
      500,
    );
  }

  // -- Tenant models ----------------------------------------------------------
  const next: QueryArgs = { ...args };

  if (READ_OPS.has(operation) || WHERE_WRITE_OPS.has(operation)) {
    next["where"] = scopeWhere(model, next["where"], "instituteId", ctx.instituteId);
  }
  if (READ_OPS.has(operation) && SOFT_DELETE_MODELS.has(model)) {
    next["where"] = applySoftDeleteDefault(model, next["where"]);
  }

  if (CREATE_OPS.has(operation)) {
    const data = next["data"];
    next["data"] = Array.isArray(data)
      ? data.map((row) => scopeCreateData(model, row, ctx.instituteId))
      : scopeCreateData(model, data, ctx.instituteId);
  }
  if (operation === "update" || operation === "updateMany" || operation === "updateManyAndReturn") {
    assertNoTenantReassignment(model, next["data"], ctx.instituteId);
  }
  if (operation === "upsert") {
    next["create"] = scopeCreateData(model, next["create"], ctx.instituteId);
    assertNoTenantReassignment(model, next["update"], ctx.instituteId);
  }

  return next;
}

// ---------------------------------------------------------------------------
// The extension + client factory
// ---------------------------------------------------------------------------

function tenantExtension(ctx: TenantContext) {
  return Prisma.defineExtension({
    name: "tenant-scope",
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          return query(scopeQueryArgs(model, operation, args ?? {}, ctx));
        },
      },
    },
  });
}

/**
 * Tenant-scoped client over an existing PrismaClient. Kept as a pure factory
 * (no `server-only`, no singleton import) so the integration rig can apply it
 * to a testcontainer-backed client; runtime code reaches it through
 * `withTenantTransaction` in rls.ts.
 */
export function createTenantClient(client: PrismaClient, ctx: TenantContext) {
  return client.$extends(tenantExtension(ctx));
}

export type TenantClient = ReturnType<typeof createTenantClient>;
