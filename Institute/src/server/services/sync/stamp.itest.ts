import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { allocateRowVersions } from "@/server/services/sync/stamp";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * The write-path primitive under real concurrency (sync-decision §3.1):
 * `institute_sync_counters` row-lock allocation must yield gap-free,
 * commit-ordered, disjoint ranges across parallel transactions.
 */

const INSTITUTE = "0197b000-0000-7000-8000-00000000000a";
const USER = "0197b000-0000-7000-8000-0000000000e1";

const ctx: TenantContext = {
  instituteId: INSTITUTE,
  userId: USER,
  role: "admin",
  requestId: "req_stamp_itest",
};

let superPool: Pool;

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";

  superPool = createSuperPool();
  const now = new Date();
  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Stamp Institute', 'stamp-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 0, 1)`,
    [INSTITUTE],
  );
});

afterAll(async () => {
  await superPool.end();
});

describe("allocateRowVersions against Postgres", () => {
  it("10 parallel transactions × 3 versions = exactly 1..30, no gaps, no dupes", async () => {
    const allocations = await Promise.all(
      Array.from({ length: 10 }, () =>
        withTenantTransaction(ctx, (tx) =>
          allocateRowVersions(tx, INSTITUTE, 3),
        ),
      ),
    );

    const all = allocations.flat().map((v) => Number(v));
    expect(all).toHaveLength(30);
    expect(new Set(all).size).toBe(30);
    expect([...all].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 30 }, (_, i) => i + 1),
    );
    // Each transaction's range is itself contiguous (range assignment).
    for (const range of allocations) {
      expect(range.map((v) => Number(v))).toEqual([
        Number(range[0]),
        Number(range[0]) + 1,
        Number(range[0]) + 2,
      ]);
    }

    const counter = await superPool.query<{ last_version: string }>(
      "SELECT last_version FROM institute_sync_counters WHERE institute_id = $1",
      [INSTITUTE],
    );
    expect(counter.rows[0]?.last_version).toBe("30");
  });

  it("throws INT_SYNC_COUNTER_MISSING for a tenant without a counter row", async () => {
    const orphanInstitute = "0197b000-0000-7000-8000-00000000000b";
    const now = new Date();
    await superPool.query(
      `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
       VALUES ($1, 'No Counter', 'stamp-itest-2', 'active', $2, $2, 1)`,
      [orphanInstitute, now],
    );
    await expect(
      withTenantTransaction(
        { ...ctx, instituteId: orphanInstitute },
        (tx) => allocateRowVersions(tx, orphanInstitute, 1),
      ),
    ).rejects.toMatchObject({ code: "INT_SYNC_COUNTER_MISSING" });
  });
});
