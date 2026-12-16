import "server-only";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";

import { env } from "@/lib/env";
import { withPgSslmodeCompatibility } from "@/server/db/connection-string";

/**
 * Prisma 7 client factory (02 §15.2, ADR-2).
 *
 * Prisma 7 requires a driver adapter: we build a `pg` Pool over
 * `env.DATABASE_URL` and hand it to `@prisma/adapter-pg`. In production the
 * URL points at the Supavisor transaction-mode pooler as `app_runtime`
 * (04 §4.1). NOTE: with a driver adapter the `?connection_limit=`/
 * `?pool_timeout=` URL params are Prisma-native-engine config and are
 * IGNORED — this Pool's `max`/`connectionTimeoutMillis` are what actually
 * govern per-instance connections (11 §3).
 *
 * This module is the ONLY place a PrismaClient is constructed for runtime
 * use. Everything tenant-scoped goes through `createTenantClient` /
 * `withTenantTransaction` (ADR-2 layer 1 + RLS layer 2); the bare client is
 * reserved for the platform DAL and infrastructure code.
 */

/**
 * Serverless (Vercel) pool size — sized for the worst confirmed fan-out, the
 * first-login burst (11 §3): a cold /dashboard render opens ~12 concurrent
 * interactive tenant transactions (one per `'use cache'` widget) while the
 * offline-sync engine's first run (register-device → bootstrap paging → pull)
 * holds another on the same Fluid instance. Every transaction pays real
 * round trips to Supavisor (BEGIN + set_config + queries + COMMIT), so a
 * 2-wide pool serialized that queue ~7 deep and the tail blew Prisma's
 * `maxWait` (P2028, "unable to start a transaction") at production RTT.
 * 10 drains the same burst in ≤ 2 waves (< 1 s tail). Budget: ~12 peak
 * instances × 10 = 120 client connections — comfortably inside Supavisor's
 * client ceiling (~200 on free tier, ~400 on Small); real pooling happens
 * server-side at the pooler, which exists precisely to absorb this.
 */
const SERVERLESS_POOL_SIZE = 10;
const DEV_POOL_SIZE = 5;

/**
 * Bound on waiting for a pool slot / TCP connect. Deliberately ABOVE the
 * transaction `maxWait` (5 s, rls.ts DEFAULT_TX) so pool starvation surfaces
 * as Prisma's canonical P2028 — not a raw pg "timeout exceeded when trying
 * to connect" — while a dead database still fails the request in bounded
 * time instead of hanging on pg's default of forever.
 */
const CONNECTION_TIMEOUT_MS = 10_000;

/**
 * Local pool size. `PG_POOL_MAX` overrides for environments that drive REAL
 * concurrency through the dev fallback paths — e.g. the payments-core
 * integration rig pushing from 10 devices at once: the pg-advisory device
 * lock (sync lock.ts) pins one connection per in-flight push, so a 5-wide
 * pool gridlocks when concurrent pushes ≥ pool size (production is immune:
 * Redis lock pins nothing and Supavisor owns pooling).
 */
function poolMax(): number {
  const override = Number(process.env.PG_POOL_MAX);
  if (Number.isSafeInteger(override) && override > 0) return override;
  return process.env.VERCEL ? SERVERLESS_POOL_SIZE : DEV_POOL_SIZE;
}

function createClient(): PrismaClient {
  const pool = new Pool({
    connectionString: withPgSslmodeCompatibility(env.DATABASE_URL),
    max: poolMax(),
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  });
  return new PrismaClient({ adapter: new PrismaPg(pool) });
}

/**
 * Dev singleton via `globalThis` so Next.js HMR module re-evaluation does not
 * leak pg pools; in production a plain module-scope singleton suffices.
 */
const globalForDb = globalThis as typeof globalThis & {
  __institutePrisma?: PrismaClient;
};

let productionClient: PrismaClient | undefined;

/** The process-wide Prisma client. Lazy so importing never touches env. */
export function getDb(): PrismaClient {
  if (process.env.NODE_ENV === "production") {
    return (productionClient ??= createClient());
  }
  return (globalForDb.__institutePrisma ??= createClient());
}
