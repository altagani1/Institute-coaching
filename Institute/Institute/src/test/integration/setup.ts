import fs from "node:fs";
import path from "node:path";

import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";

/**
 * Integration-test global setup (vitest.integration.config.ts `globalSetup`).
 *
 * Boots ONE postgres:16-alpine testcontainer per run, applies every committed
 * migration, makes `app_runtime` connectable, and hands the connection URLs
 * to the workers via vitest's provide/inject channel (live objects such as a
 * pg Pool cannot cross the worker boundary — src/test/integration/db.ts
 * exposes pool factories over the injected URLs).
 *
 * Supabase parity: migrations run AS `supa_owner` — a NOSUPERUSER,
 * NOBYPASSRLS LOGIN role mirroring Supabase's `postgres` — so every table is
 * OWNED by a role that `FORCE ROW LEVEL SECURITY` actually binds, exactly
 * like production (where the container's true superuser has implicit
 * BYPASSRLS and silently disables every policy). The superuser URL remains
 * available for fixture arrangement only.
 *
 * Migrations are executed by streaming the committed `migration.sql` files
 * straight through pg rather than via `prisma migrate deploy`: no CLI
 * subprocess/config/env juggling, no network access beyond the already-pulled
 * image, several seconds faster — and it exercises the EXACT SQL that ships,
 * including the hand-written role/RLS/grant sections Prisma cannot express
 * (02 §15.3). node-postgres runs a multi-statement simple query as one
 * implicit transaction, which matches `prisma migrate` semantics.
 */

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../../../prisma/migrations");

/** app_runtime is created NOLOGIN by the baseline (roles are cluster-level). */
const APP_RUNTIME_PASSWORD = "app_runtime_itest";
/** Supabase-`postgres`-parity owner role (NOSUPERUSER, NOBYPASSRLS). */
const SUPA_OWNER_PASSWORD = "supa_owner_itest";

interface ProvideChannel {
  provide(key: "integrationSuperUrl", value: string): void;
  provide(key: "integrationRuntimeUrl", value: string): void;
  provide(key: "integrationOwnerUrl", value: string): void;
}

export default async function globalSetup(
  project: ProvideChannel,
): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer("postgres:16-alpine").start();
  const superUrl = container.getConnectionUri();
  const database = container.getDatabase();

  const superClient = new Client({ connectionString: superUrl });
  await superClient.connect();
  try {
    // Mirror Supabase's `postgres`: LOGIN, CREATEROLE (the baseline creates
    // app_runtime/app_migrator), owns the schema — but NO superuser and NO
    // BYPASSRLS, so FORCE RLS policies evaluate for it as table owner.
    await superClient.query(
      `CREATE ROLE supa_owner LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS
         PASSWORD '${SUPA_OWNER_PASSWORD}'`,
    );
    // CREATE on the database (trusted extensions: citext/pg_trgm/btree_gist)
    // and on public (PG15+ locked the public schema down for non-owners).
    await superClient.query(`GRANT CREATE ON DATABASE "${database}" TO supa_owner`);
    await superClient.query("GRANT CREATE, USAGE ON SCHEMA public TO supa_owner");
  } finally {
    await superClient.end();
  }

  const ownerUrl = new URL(superUrl);
  ownerUrl.username = "supa_owner";
  ownerUrl.password = SUPA_OWNER_PASSWORD;

  const ownerClient = new Client({ connectionString: ownerUrl.toString() });
  await ownerClient.connect();
  try {
    const migrationDirs = fs
      .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const dir of migrationDirs) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, dir, "migration.sql"), "utf8");
      await ownerClient.query(sql);
    }
    // Let the tests connect AS the runtime role to observe RLS behavior.
    await ownerClient.query(
      `ALTER ROLE app_runtime LOGIN PASSWORD '${APP_RUNTIME_PASSWORD}'`,
    );
  } finally {
    await ownerClient.end();
  }

  const runtimeUrl = new URL(superUrl);
  runtimeUrl.username = "app_runtime";
  runtimeUrl.password = APP_RUNTIME_PASSWORD;

  project.provide("integrationSuperUrl", superUrl);
  project.provide("integrationRuntimeUrl", runtimeUrl.toString());
  project.provide("integrationOwnerUrl", ownerUrl.toString());

  return async () => {
    await container.stop();
  };
}
