import { Prisma } from "@prisma/client";

import { getDb } from "@/server/db/client";
import { runSerializable, type SerializableOptions } from "@/server/db/serializable";
import {
  createTenantClient,
  type TenantClient,
  type TenantContext,
} from "@/server/db/tenant";

/**
 * RLS-aware transaction wrappers (ADR-2 layer 2, 04 §4.2, 03 §5).
 *
 * ALL service-layer writes go through these. Each wrapper opens an interactive
 * `$transaction` whose FIRST statement sets the transaction-scoped GUCs via
 * parameterized `set_config(..., true)` — never string interpolation. `SET
 * LOCAL` semantics (the third argument `true`) make this safe under pooled
 * connections: the setting dies with the transaction.
 *
 * Layering reminder: the tenant client (tenant.ts) is the PRIMARY enforcement;
 * these GUCs make the Postgres policies (02 §1.3) enforce the same boundary as
 * defense-in-depth under the non-BYPASSRLS `app_runtime` role.
 */

export interface TransactionOptions {
  isolationLevel?: Prisma.TransactionIsolationLevel;
  maxWait?: number;
  timeout?: number;
}

/** 03 §5.2 fixed bounds. */
const DEFAULT_TX = { maxWait: 5_000, timeout: 15_000 } as const;

/** What `fn` receives inside `withTenantTransaction` (no nested $transaction). */
export type TenantTransaction = Omit<
  TenantClient,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends"
>;

/** What `fn` receives inside `withPlatformTransaction`. */
export type PlatformTransaction = Prisma.TransactionClient;

/** Actor for platform-DAL transactions (super admin surface, ADR-2). */
export interface PlatformContext {
  userId: string;
  requestId: string;
}

/**
 * Tenant transaction: tenant-scoped client + `app.institute_id` /
 * `app.role` / `app.user_id` GUCs so every RLS policy applies (04 §4.2).
 */
export async function withTenantTransaction<T>(
  ctx: TenantContext,
  fn: (tx: TenantTransaction) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const tenantDb = createTenantClient(getDb(), ctx);
  return tenantDb.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT set_config('app.institute_id', ${ctx.instituteId}, true),
             set_config('app.role',         ${ctx.role},        true),
             set_config('app.user_id',      ${ctx.userId},      true)`;
    return fn(tx);
  }, { ...DEFAULT_TX, ...options });
}

/**
 * `P2028` = the transaction could not START within `maxWait` (pool-slot
 * starvation) or was torn down by the engine's transaction timer — never a
 * statement/data error.
 */
function isTransactionApiTimeout(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2028"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * READ-ONLY tenant transaction with ONE jittered retry on `P2028` — tail
 * insurance for concurrency spikes (the first-login stampede, 11 §3), NOT a
 * substitute for pool sizing: the pool is sized so the burst never starves
 * (client.ts), and this absorbs the residual tail when a serverless instance
 * momentarily exceeds that budget. Retrying is safe ONLY because `fn` reads:
 * a P2028 attempt either never started or was rolled back, but write paths —
 * money paths above all — must keep their own exactly-once semantics
 * (`withSerializableTenantTransaction` + idempotent replay) and NEVER route
 * through this helper.
 */
export async function withTenantReadTransaction<T>(
  ctx: TenantContext,
  fn: (tx: TenantTransaction) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  try {
    return await withTenantTransaction(ctx, fn, options);
  } catch (error) {
    if (!isTransactionApiTimeout(error)) throw error;
    // 50–250 ms jitter: enough for a starved queue to drain a wave without
    // re-synchronizing the herd.
    await sleep(50 + Math.random() * 200);
    return withTenantTransaction(ctx, fn, options);
  }
}

/**
 * Platform transaction (ADR-2 super-admin model): unscoped base client with
 * `app.role = 'super_admin'`, which platform-table policies honor. Reserved
 * for the platform DAL (institute provisioning, platform dashboards) and the
 * cron jobs' cross-institute reads/ledger writes (09 §5).
 *
 * `app.institute_id` is pinned to the all-zeros uuid: on a POOLED connection
 * a previous tenant transaction's `SET LOCAL` leaves the custom GUC defined
 * with an empty-string session value, and the `tenant_isolation` policies'
 * `current_setting(...)::uuid` cast would raise 22P02 during row checks even
 * though `platform_access` grants the row. The nil uuid parses and matches
 * no institute, so tenant policies evaluate cleanly to false.
 */
export async function withPlatformTransaction<T>(
  ctx: PlatformContext,
  fn: (tx: PlatformTransaction) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  return getDb().$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT set_config('app.role',         'super_admin', true),
             set_config('app.user_id',      ${ctx.userId}, true),
             set_config('app.institute_id', '00000000-0000-0000-0000-000000000000', true)`;
    return fn(tx);
  }, { ...DEFAULT_TX, ...options });
}

/**
 * Money-path composition (03 §5.3): SERIALIZABLE tenant transaction with
 * retry-on-40001. One attempt = one fresh transaction.
 */
export async function withSerializableTenantTransaction<T>(
  ctx: TenantContext,
  fn: (tx: TenantTransaction) => Promise<T>,
  options?: Omit<TransactionOptions, "isolationLevel"> & SerializableOptions,
): Promise<T> {
  const { retries, ...txOptions } = options ?? {};
  return runSerializable(
    () =>
      withTenantTransaction(ctx, fn, {
        ...txOptions,
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      }),
    { retries },
  );
}
