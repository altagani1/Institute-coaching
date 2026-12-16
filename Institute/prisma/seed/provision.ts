/**
 * Per-institute bootstrap — seed-side DELEGATION (02 §17.2).
 *
 * The provisioning logic lives in the runtime service
 * (src/server/services/platform/provision-institute.ts); this wrapper only
 * supplies it a Prisma client (driver adapter over pg, superuser connection —
 * RLS bypassed, so no GUC dance is needed) and one transaction. One code
 * path: "seeded" and "runtime-created" institutes cannot drift.
 *
 * The service module is imported DIRECTLY (not via the `@/server/services/
 * platform` barrel): the barrel carries the `server-only` poison pill, which
 * throws under tsx. That bypass is deliberate and documented on both sides.
 *
 * Note the transaction split: provisioning commits in its own Prisma
 * transaction, then demo data streams through the seed's postgres.js
 * connection. A mid-seed failure can leave a provisioned-but-empty institute;
 * demo.ts's delete-and-recreate keeps re-runs idempotent.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import {
  provisionInstitute,
  type ProvisionInstituteInput,
  type ProvisionInstituteResult,
} from '../../src/server/services/platform/provision-institute';
import { requireEnv } from './lib';

export type { ProvisionInstituteInput, ProvisionInstituteResult };

/** Run the runtime provisioning service in one dedicated transaction. */
export async function provisionInstituteFromSeed(
  input: ProvisionInstituteInput,
): Promise<ProvisionInstituteResult> {
  const url = process.env.DIRECT_URL ?? requireEnv('DATABASE_URL');
  const pool = new Pool({ connectionString: url, max: 2 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    return await prisma.$transaction((tx) => provisionInstitute(tx, input), {
      maxWait: 5_000,
      timeout: 30_000,
    });
  } finally {
    await prisma.$disconnect();
  }
}
