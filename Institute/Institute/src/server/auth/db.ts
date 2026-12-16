import type { Prisma } from "@prisma/client";

import { getDb } from "@/server/db/client";

/**
 * Auth-layer database access, unified onto the shared Prisma client
 * (`src/server/db/client.ts` — the ONLY place a PrismaClient is constructed
 * for runtime use).
 *
 * Auth queries run BEFORE tenant context exists (looking up a user by email
 * is what establishes tenancy), so `authTx` opens an interactive transaction
 * that sets the platform GUC — under the production `app_runtime` role the
 * baseline `platform_access` RLS policies on `users`/`sessions`/
 * `login_history` key on it (04 §4.3). Parameterized `set_config`,
 * transaction-local, per 04 §4.2. This is `withPlatformTransaction` minus
 * the `app.user_id` GUC, which cannot exist pre-authentication.
 */

/** Prisma transaction client type (subset available inside $transaction). */
export type AuthTxClient = Prisma.TransactionClient;

/** Run auth-service queries in a transaction carrying the platform RLS GUC. */
export async function authTx<T>(
  fn: (tx: AuthTxClient) => Promise<T>,
): Promise<T> {
  return getDb().$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.role', 'super_admin', true)`;
    return fn(tx);
  });
}
