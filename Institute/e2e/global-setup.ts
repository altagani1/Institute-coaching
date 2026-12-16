import { execSync } from "node:child_process";

import { Client } from "pg";

/**
 * E2E database precondition (12-roadmap §2.5: e2e runs against the local
 * docker Postgres seeded with the demo institute).
 *
 * Strategy — check, then reseed only when needed:
 * 1. Probe for the seed marker (the `alfalah-academy` demo institute).
 * 2. Marker present → proceed. The suites create their own timestamped
 *    records and pick "current first defaulter"-style fixtures, so a
 *    previously-exercised seed stays usable run after run.
 * 3. Marker missing (fresh volume, failed migration, dropped schema) → run
 *    `npm run db:reset` (`prisma migrate reset --force && prisma db seed`).
 *    ⚠️ CONSENT: this DESTROYS every row in the target database. It only
 *    ever runs against DATABASE_URL (default: the dedicated local docker
 *    instance on :5433 from docker-compose.yml) and only when the demo
 *    marker is absent — or when you explicitly opt in with `E2E_DB_RESET=1`
 *    to force a pristine reseed.
 */

const DEFAULT_DB_URL =
  "postgresql://postgres:postgres@localhost:5433/institute_erp";

function databaseUrl(): string {
  const fromEnv = process.env.DATABASE_URL;
  return fromEnv === undefined || fromEnv === "" ? DEFAULT_DB_URL : fromEnv;
}

async function seedMarkerPresent(url: string): Promise<boolean> {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const result = await client.query(
      "SELECT 1 FROM institutes WHERE slug = 'alfalah-academy' LIMIT 1",
    );
    return result.rowCount === 1;
  } catch {
    // Unreachable DB or missing table (migrations never ran) — reseed path.
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

export default async function globalSetup(): Promise<void> {
  const url = databaseUrl();
  const force = process.env.E2E_DB_RESET === "1";
  if (!force && (await seedMarkerPresent(url))) {
    return;
  }
  console.log(
    force
      ? "[e2e] E2E_DB_RESET=1 — resetting and reseeding the database…"
      : "[e2e] demo seed marker missing — resetting and reseeding the database…",
  );
  execSync("npm run db:reset", {
    stdio: "inherit",
    env: {
      ...process.env,
      DATABASE_URL: url,
      DIRECT_URL: url,
      SEED_SUPER_ADMIN_PASSWORD:
        process.env.SEED_SUPER_ADMIN_PASSWORD ?? "E2E-Test-Only-Superadmin!42",
    },
  });
  if (!(await seedMarkerPresent(url))) {
    throw new Error(
      "[e2e] db:reset completed but the demo institute is still missing — check prisma/seed output.",
    );
  }
}
