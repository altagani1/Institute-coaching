import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@prisma/client";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppError } from "@/lib/errors";
import { createRuntimePool, createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

import { withTenantTransaction } from "./rls";
import { createTenantClient, type TenantContext } from "./tenant";

/**
 * RLS defense-in-depth (04 §4) + tenant-extension integration tests against
 * a real postgres:16-alpine with the committed baseline migration applied.
 *
 * Superuser connections BYPASS RLS, so:
 *  - policy tests (a–d) run over the `app_runtime` pool (the production role);
 *  - extension tests (e) run over a superuser Prisma client, isolating the
 *    app-layer rewriting from the database policies;
 *  - the composed test (f) runs `withTenantTransaction` over `app_runtime`,
 *    exercising extension + GUC + policies together — the real runtime path.
 */

const INSTITUTE_A = "0197a000-0000-7000-8000-00000000000a";
const INSTITUTE_B = "0197a000-0000-7000-8000-00000000000b";
const CLASS_A = "0197a000-0000-7000-8000-0000000000a1";
const CLASS_B = "0197a000-0000-7000-8000-0000000000b1";
const USER_A = "0197a000-0000-7000-8000-0000000000e1";

const ctxA: TenantContext = {
  instituteId: INSTITUTE_A,
  userId: USER_A,
  role: "admin",
  requestId: "req_itest",
};

let superPool: Pool;
let runtimePool: Pool;
let basePrisma: PrismaClient;

beforeAll(async () => {
  superPool = createSuperPool();
  runtimePool = createRuntimePool();
  basePrisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: superUrl() }),
  });

  // src/server/db/client.ts (used by withTenantTransaction) reads env.* —
  // point it at the app_runtime container connection before first use.
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";

  // Fixtures (superuser — bypasses RLS): two institutes, one class each.
  const now = new Date();
  for (const [id, name, slug] of [
    [INSTITUTE_A, "Institute A", "itest-a"],
    [INSTITUTE_B, "Institute B", "itest-b"],
  ] as const) {
    await superPool.query(
      `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
       VALUES ($1, $2, $3, 'active', $4, $4, 1)`,
      [id, name, slug, now],
    );
  }
  for (const [id, instituteId, name] of [
    [CLASS_A, INSTITUTE_A, "Class 6"],
    [CLASS_B, INSTITUTE_B, "Class 7"],
  ] as const) {
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order, created_at, updated_at,
                            version, row_version, hlc)
       VALUES ($1, $2, $3, 6, $4, $4, 1, 1, '0000000000000-0000-ITEST')`,
      [id, instituteId, name, now],
    );
  }
});

afterAll(async () => {
  await basePrisma.$disconnect();
  await superPool.end();
  await runtimePool.end();
});

describe("RLS policies under app_runtime", () => {
  it("(a) returns zero rows when no tenant GUC is set (deny by default)", async () => {
    const classes = await runtimePool.query("SELECT id FROM classes");
    const institutes = await runtimePool.query("SELECT id FROM institutes");
    expect(classes.rowCount).toBe(0);
    expect(institutes.rowCount).toBe(0);
  });

  it("(b) returns only institute A's rows with A's GUC set", async () => {
    const client = await runtimePool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.institute_id', $1, true)", [INSTITUTE_A]);
      const classes = await client.query<{ id: string }>("SELECT id FROM classes");
      expect(classes.rows.map((r) => r.id)).toEqual([CLASS_A]);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("(c) cross-tenant UPDATE affects 0 rows", async () => {
    const client = await runtimePool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.institute_id', $1, true)", [INSTITUTE_A]);
      // Explicitly aimed at B's row: RLS filters it out of the update set.
      const targeted = await client.query(
        "UPDATE classes SET name = 'hijacked' WHERE id = $1",
        [CLASS_B],
      );
      expect(targeted.rowCount).toBe(0);
      // Unqualified update can only ever reach A's rows.
      const broad = await client.query("UPDATE classes SET name = name");
      expect(broad.rowCount).toBe(1);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const untouched = await superPool.query<{ name: string }>(
      "SELECT name FROM classes WHERE id = $1",
      [CLASS_B],
    );
    expect(untouched.rows[0]?.name).toBe("Class 7");
  });

  it("(d) DELETE on fee_payments is denied for app_runtime (grant revoked)", async () => {
    // Fresh connection: on pooled connections a previous transaction's
    // `set_config(..., local)` leaves the custom GUC as '' after commit, and
    // the planner trips over ''::uuid (22P02) before the executor's
    // privilege check would report 42501.
    const client = new Client({ connectionString: runtimeUrl() });
    await client.connect();
    try {
      await expect(client.query("DELETE FROM fee_payments")).rejects.toMatchObject({
        code: "42501", // insufficient_privilege
      });
    } finally {
      await client.end();
    }
  });
});

describe("(e) tenant extension (superuser client — app-layer isolation only)", () => {
  it("scopes reads to the context institute", async () => {
    const tenantA = createTenantClient(basePrisma, ctxA);
    const classes = await tenantA.class.findMany();
    expect(classes.map((c) => c.id)).toEqual([CLASS_A]);

    // Institute is special-cased: tenant key is the id column.
    const institutes = await tenantA.institute.findMany();
    expect(institutes.map((i) => i.id)).toEqual([INSTITUTE_A]);
  });

  it("injects institute_id into create data", async () => {
    const tenantA = createTenantClient(basePrisma, ctxA);
    const id = "0197a000-0000-7000-8000-0000000000a2";
    // instituteId is intentionally omitted — the extension injects it.
    await tenantA.class.create({
      data: {
        id,
        name: "Injected",
        levelOrder: 7,
        rowVersion: 2n,
        hlc: "0000000000000-0001-ITEST",
      } as Prisma.ClassUncheckedCreateInput,
    });
    const row = await superPool.query<{ institute_id: string }>(
      "SELECT institute_id FROM classes WHERE id = $1",
      [id],
    );
    expect(row.rows[0]?.institute_id).toBe(INSTITUTE_A);
    await superPool.query("DELETE FROM classes WHERE id = $1", [id]);
  });

  it("throws TENANT_MISMATCH on cross-tenant writes", async () => {
    const tenantA = createTenantClient(basePrisma, ctxA);
    await expect(
      tenantA.class.create({
        data: {
          id: "0197a000-0000-7000-8000-0000000000a3",
          instituteId: INSTITUTE_B,
          name: "Smuggled",
          levelOrder: 8,
          rowVersion: 3n,
          hlc: "0000000000000-0002-ITEST",
        },
      }),
    ).rejects.toMatchObject({ code: "TENANT_MISMATCH" });

    await expect(
      tenantA.class.updateMany({
        where: { instituteId: INSTITUTE_B },
        data: { name: "hijacked" },
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof AppError && e.code === "TENANT_MISMATCH",
    );
  });

  it("applies the soft-delete default with the where-clause escape hatch", async () => {
    const tenantA = createTenantClient(basePrisma, ctxA);
    const id = "0197a000-0000-7000-8000-0000000000a4";
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order, created_at, updated_at,
                            version, row_version, hlc, deleted_at)
       VALUES ($1, $2, 'Ghost', 9, now(), now(), 1, 4, '0000000000000-0003-ITEST', now())`,
      [id, INSTITUTE_A],
    );

    // Default read: soft-deleted row is invisible.
    const live = await tenantA.class.findMany();
    expect(live.map((c) => c.id)).toEqual([CLASS_A]);

    // Escape hatch: mention deletedAt explicitly.
    const onlyDeleted = await tenantA.class.findMany({
      where: { deletedAt: { not: null } },
    });
    expect(onlyDeleted.map((c) => c.id)).toEqual([id]);

    const includingDeleted = await tenantA.class.findMany({
      where: { deletedAt: {} },
      orderBy: { levelOrder: "asc" },
    });
    expect(includingDeleted.map((c) => c.id)).toEqual([CLASS_A, id]);

    await superPool.query("DELETE FROM classes WHERE id = $1", [id]);
  });
});

describe("(f) withTenantTransaction over app_runtime (extension + GUC + RLS)", () => {
  it("sees only tenant rows and can write its audit trail", async () => {
    const rows = await withTenantTransaction(ctxA, async (tx) => {
      await tx.auditLog.create({
        data: {
          occurredAt: new Date(),
          id: "0197a000-0000-7000-8000-0000000000f1",
          instituteId: INSTITUTE_A,
          actorId: USER_A,
          actorRole: "admin",
          action: "itest.smoke",
          source: "online",
        },
      });
      return tx.class.findMany();
    });
    expect(rows.map((r) => r.id)).toEqual([CLASS_A]);

    const audit = await superPool.query(
      "SELECT action FROM audit_logs WHERE institute_id = $1",
      [INSTITUTE_A],
    );
    expect(audit.rows).toEqual([{ action: "itest.smoke" }]);
  });
});
