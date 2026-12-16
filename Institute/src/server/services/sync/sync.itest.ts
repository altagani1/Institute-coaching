import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppError } from "@/lib/errors";
import { encodeHlc } from "@/lib/hlc";
import {
  BootstrapRequestSchema,
  DEVICE_CODE_PATTERN,
  PullRequestSchema,
  PushRequestSchema,
  type PushRequest,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { bootstrapTable } from "@/server/services/sync/bootstrap";
import { SYNC_TABLES } from "@/server/services/sync/buckets";
import { registerDevice } from "@/server/services/sync/device";
import { pullChanges } from "@/server/services/sync/pull";
import { applyPush } from "@/server/services/sync/push";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * End-to-end sync-engine integration suite over the real Postgres rig
 * (testcontainers, committed migrations, `app_runtime` role → RLS live):
 * register-device, 426 gate, push FIFO/gap/idempotency, field-LWW both
 * directions + `sync_conflicts`, clock-skew rejection, dead-letter +
 * watermark advance + entity parking, pull cursor pagination + role-bucket
 * exclusion, tombstones, scope/epoch resets, bootstrap authorization.
 *
 * Tests are ORDER-DEPENDENT within this file (a device's watermark is a
 * running fixture) — vitest runs them serially per file.
 */

const INSTITUTE = "0197c000-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c000-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c000-0000-7000-8000-0000000000e2";
const REC_USER = "0197c000-0000-7000-8000-0000000000e3";

// Academic fixtures (row_versions ≤ 10 — invisible to pulls from cursor 997).
const SESSION_FIX = "0197c000-0000-7000-8000-0000000000a1";
const CLASS_FIX = "0197c000-0000-7000-8000-0000000000c1";
const SECTION_FIX = "0197c000-0000-7000-8000-0000000000c2";
const BATCH_FIX = "0197c000-0000-7000-8000-0000000000c3";
const SUBJECT_FIX = "0197c000-0000-7000-8000-0000000000c4";
const TEACHER_FIX = "0197c000-0000-7000-8000-0000000000d1";
const ASSIGNMENT_FIX = "0197c000-0000-7000-8000-0000000000d2";
const STUDENT_FIX = "0197c000-0000-7000-8000-0000000000d3";
const ENROLLMENT_FIX = "0197c000-0000-7000-8000-0000000000d4";
const PAYMENT_FIX = "0197c000-0000-7000-8000-0000000000d5";

// Rows minted by push tests.
const CLASS_NEW = "0197c000-0000-7000-8000-0000000000f1";
const SUBJECT_PHY = "0197c000-0000-7000-8000-0000000000f2";
const SUBJECT_CHEM = "0197c000-0000-7000-8000-0000000000f3";
const SUBJECT_PARKED = "0197c000-0000-7000-8000-0000000000f4";
const POISON_ENTITY = "0197c000-0000-7000-8000-0000000000f9";

const BUILD = "2026.07.26-1";
const FIX_HLC = "0000000000000-0000-FIX";

/** Past-dated capture times (legitimate offline HLCs, §9). */
const T0 = Date.now() - 60 * 60 * 1000;
const hlcAt = (offsetMs: number, device = "K7QX"): string =>
  encodeHlc({ physical: T0 + offsetMs, logical: 0, deviceId: device });

let superPool: Pool;
let adminDev1: RegisterDeviceResponse;
let adminDev2: RegisterDeviceResponse;
let teacherDev: RegisterDeviceResponse;
let recDev: RegisterDeviceResponse;

function token(
  userId: string,
  role: DeviceTokenContext["role"],
  deviceId?: string,
): DeviceTokenContext {
  return {
    userId,
    instituteId: INSTITUTE,
    role,
    ...(deviceId !== undefined ? { deviceId } : {}),
    scopeVersion: 1,
    permissionsVersion: "v1",
    sessionId: "sess-itest",
    jti: "jti-itest",
  };
}

interface MutationInput {
  mutationId: number;
  type: string;
  args: unknown;
  hlc: string;
  entityIds: string[];
  opSchema?: number;
}

function pushRequest(deviceId: string, mutations: MutationInput[]): PushRequest {
  return PushRequestSchema.parse({
    deviceId,
    schemaVersion: 2,
    clientBuild: BUILD,
    mutations: mutations.map((m) => ({
      mutationId: m.mutationId,
      type: m.type,
      opSchema: m.opSchema ?? 1,
      hlc: m.hlc,
      args: m.args,
      entityIds: m.entityIds,
      enqueuedAt: new Date(T0).toISOString(),
    })),
  });
}

function pullRequest(
  deviceId: string,
  cursor: string,
  overrides?: Partial<{ scopeVersion: number; epoch: number; limit: number }>,
) {
  return PullRequestSchema.parse({
    deviceId,
    schemaVersion: 2,
    clientBuild: BUILD,
    cursor,
    scopeVersion: overrides?.scopeVersion ?? 1,
    epoch: overrides?.epoch ?? 1,
    ...(overrides?.limit !== undefined ? { limit: overrides.limit } : {}),
  });
}

async function expectAppError(
  promise: Promise<unknown>,
): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error("expected an AppError, but the call succeeded");
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA = "2"; // 426 gate fixture

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Sync Institute', 'sync-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  // Mirrors the seeded demo counter (last_version 997).
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );

  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@sync.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@sync.itest", "Teacher"],
    [REC_USER, "receptionist", "rec@sync.itest", "Receptionist"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }

  // Academic scaffolding at low row_versions (pull-fixture background).
  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', $3, $3, 1, 1, $4)`,
    [SESSION_FIX, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO classes (id, institute_id, name, level_order, created_at, updated_at,
                          version, row_version, hlc)
     VALUES ($1, $2, 'Class 6', 6, $3, $3, 1, 2, $4)`,
    [CLASS_FIX, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO sections (id, institute_id, class_id, name, created_at, updated_at,
                           version, row_version, hlc)
     VALUES ($1, $2, $3, 'A', $4, $4, 1, 3, $5)`,
    [SECTION_FIX, INSTITUTE, CLASS_FIX, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, created_at,
                          updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27 Morning', $4, $4, 1, 4, $5)`,
    [BATCH_FIX, INSTITUTE, SESSION_FIX, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO subjects (id, institute_id, name, code, created_at, updated_at,
                           version, row_version, hlc)
     VALUES ($1, $2, 'Mathematics', 'MATH', $3, $3, 1, 5, $4)`,
    [SUBJECT_FIX, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO teachers (id, institute_id, user_id, full_name, gender, joining_date,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'Teacher', 'female', '2026-01-01', $4, $4, 1, 6, $5)`,
    [TEACHER_FIX, INSTITUTE, TEACHER_USER, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO teacher_assignments (id, institute_id, teacher_id, subject_id,
                                      class_id, section_id, batch_id, created_at,
                                      updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 1, 7, $9)`,
    [ASSIGNMENT_FIX, INSTITUTE, TEACHER_FIX, SUBJECT_FIX, CLASS_FIX, SECTION_FIX, BATCH_FIX, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                           updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Ali Raza', 'male', $3, $3, 1, 8, $4)`,
    [STUDENT_FIX, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id,
                              batch_id, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 1, 9, $8)`,
    [ENROLLMENT_FIX, INSTITUTE, STUDENT_FIX, CLASS_FIX, SECTION_FIX, BATCH_FIX, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO fee_payments (id, institute_id, student_id, amount_paisa, method,
                               collected_at, created_at, updated_at, version,
                               row_version, hlc)
     VALUES ($1, $2, $3, 350000, 'cash'::payment_method, $4, $4, $4, 1, 10, $5)`,
    [PAYMENT_FIX, INSTITUTE, STUDENT_FIX, now, FIX_HLC],
  );

  const register = { platform: "itest", clientBuild: BUILD, schemaVersion: 2 };
  adminDev1 = await registerDevice(token(ADMIN_USER, "admin"), register, "req_reg1");
  adminDev2 = await registerDevice(token(ADMIN_USER, "admin"), register, "req_reg2");
  teacherDev = await registerDevice(token(TEACHER_USER, "teacher"), register, "req_reg3");
  recDev = await registerDevice(token(REC_USER, "receptionist"), register, "req_reg4");
});

afterAll(async () => {
  await superPool.end();
});

describe("register-device", () => {
  it("mints uuid deviceIds + unique base32 codes and returns gate/epoch state", async () => {
    for (const dev of [adminDev1, adminDev2, teacherDev, recDev]) {
      expect(dev.deviceCode).toMatch(DEVICE_CODE_PATTERN);
      expect(dev.scopeVersion).toBe(1);
      expect(dev.epoch).toBe(1);
      expect(dev.minSchemaVersion).toBe(2);
    }
    const codes = new Set(
      [adminDev1, adminDev2, teacherDev, recDev].map((d) => d.deviceCode),
    );
    expect(codes.size).toBe(4);

    const rows = await superPool.query(
      "SELECT id FROM sync_devices WHERE institute_id = $1",
      [INSTITUTE],
    );
    expect(rows.rowCount).toBe(4);
  });
});

describe("426 upgrade gate", () => {
  it("rejects push below MIN_CLIENT_SCHEMA with the protocol details", async () => {
    const body = {
      ...pushRequest(adminDev1.deviceId, [
        {
          mutationId: 1,
          type: "master.create",
          args: { table: "classes", id: CLASS_NEW, data: { name: "X", level_order: 1 } },
          hlc: hlcAt(0),
          entityIds: [CLASS_NEW],
        },
      ]),
      schemaVersion: 1,
    };
    const error = await expectAppError(
      applyPush(token(ADMIN_USER, "admin", adminDev1.deviceId), body, "req_426"),
    );
    expect(error.code).toBe("SYNC_UPGRADE_REQUIRED");
    expect(error.status).toBe(426);
    expect(error.details).toMatchObject({ minSchemaVersion: 2 });
  });
});

describe("push: FIFO apply, idempotency, gap", () => {
  const adminToken = () => token(ADMIN_USER, "admin", adminDev1.deviceId);

  it("applies master.create/master.update in order with gap-free cursors + sync audit", async () => {
    const response = await applyPush(
      adminToken(),
      pushRequest(adminDev1.deviceId, [
        {
          mutationId: 1,
          type: "master.create",
          args: { table: "classes", id: CLASS_NEW, data: { name: "Class 7", level_order: 7 } },
          hlc: hlcAt(1_000),
          entityIds: [CLASS_NEW],
        },
        {
          mutationId: 2,
          type: "master.create",
          args: { table: "subjects", id: SUBJECT_PHY, data: { name: "Physics", code: "PHY" } },
          hlc: hlcAt(2_000),
          entityIds: [SUBJECT_PHY],
        },
        {
          mutationId: 3,
          type: "master.update",
          args: {
            table: "classes",
            id: CLASS_NEW,
            baseVersion: 1,
            changedFields: { name: "Class 7 Blue" },
          },
          hlc: hlcAt(3_000),
          entityIds: [CLASS_NEW],
        },
      ]),
      "req_push1",
    );

    expect(response.lastMutationId).toBe(3);
    expect(response.minSchemaVersion).toBe(2);
    expect(response.control).toEqual({ killSwitch: "none" });
    expect(response.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    const applied = response.results.filter((r) => r.status === "applied");
    expect(applied[0]).toMatchObject({ effects: { rowVersions: ["998"] } });
    expect(applied[1]).toMatchObject({ effects: { rowVersions: ["999"] } });
    expect(applied[2]).toMatchObject({ effects: { rowVersions: ["1000"] } });

    const cls = await superPool.query(
      "SELECT name, version, row_version, field_hlc FROM classes WHERE id = $1",
      [CLASS_NEW],
    );
    expect(cls.rows[0]).toMatchObject({
      name: "Class 7 Blue",
      version: 2,
      row_version: "1000",
    });

    const audits = await superPool.query(
      "SELECT count(*)::int AS n FROM audit_logs WHERE institute_id = $1 AND source = 'sync'",
      [INSTITUTE],
    );
    expect((audits.rows[0] as { n: number }).n).toBe(3);
  });

  it("replays return the STORED result verbatim as skipped (same rowVersions)", async () => {
    const response = await applyPush(
      adminToken(),
      pushRequest(adminDev1.deviceId, [
        {
          mutationId: 1,
          type: "master.create",
          args: { table: "classes", id: CLASS_NEW, data: { name: "Class 7", level_order: 7 } },
          hlc: hlcAt(1_000),
          entityIds: [CLASS_NEW],
        },
      ]),
      "req_push_dup",
    );
    expect(response.lastMutationId).toBe(3);
    expect(response.results[0]).toMatchObject({
      mutationId: 1,
      status: "skipped",
      effects: { rowVersions: ["998"] },
    });
    const count = await superPool.query(
      "SELECT count(*)::int AS n FROM classes WHERE id = $1",
      [CLASS_NEW],
    );
    expect((count.rows[0] as { n: number }).n).toBe(1);
  });

  it("a sequence gap → 409 SYNC_SEQUENCE_GAP { expected }", async () => {
    const error = await expectAppError(
      applyPush(
        adminToken(),
        pushRequest(adminDev1.deviceId, [
          {
            mutationId: 10,
            type: "master.update",
            args: {
              table: "classes",
              id: CLASS_NEW,
              baseVersion: 2,
              changedFields: { name: "Skipped Ahead" },
            },
            hlc: hlcAt(4_000),
            entityIds: [CLASS_NEW],
          },
        ]),
        "req_push_gap",
      ),
    );
    expect(error.code).toBe("SYNC_SEQUENCE_GAP");
    expect(error.status).toBe(409);
    expect(error.details).toEqual({ expected: 4 });
  });
});

describe("master.update field-level LWW (push order ≠ winner)", () => {
  it("older concurrent edit loses per field; disjoint fields both survive; loser archived", async () => {
    // Device 2 edits `name` at T+9s and syncs FIRST (fast path).
    const dev2 = await applyPush(
      token(ADMIN_USER, "admin", adminDev2.deviceId),
      pushRequest(adminDev2.deviceId, [
        {
          mutationId: 1,
          type: "master.update",
          args: {
            table: "classes",
            id: CLASS_NEW,
            baseVersion: 2,
            changedFields: { name: "Set By Dev2" },
          },
          hlc: hlcAt(9_000, "M2ZP"),
          entityIds: [CLASS_NEW],
        },
      ]),
      "req_lww1",
    );
    expect(dev2.results[0]?.status).toBe("applied");

    // Device 1 pushes an EARLIER capture (T+8s) touching name + level_order
    // against a stale baseVersion: name drops, level_order applies.
    const dev1 = await applyPush(
      token(ADMIN_USER, "admin", adminDev1.deviceId),
      pushRequest(adminDev1.deviceId, [
        {
          mutationId: 4,
          type: "master.update",
          args: {
            table: "classes",
            id: CLASS_NEW,
            baseVersion: 2,
            changedFields: { name: "Set By Dev1", level_order: 9 },
          },
          hlc: hlcAt(8_000, "K7QX"),
          entityIds: [CLASS_NEW],
        },
      ]),
      "req_lww2",
    );
    const result = dev1.results[0];
    expect(result?.status).toBe("applied");
    expect(result).toMatchObject({
      conflicts: [
        {
          table: "classes",
          entityId: CLASS_NEW,
          field: "name",
          losingHlc: hlcAt(8_000, "K7QX"),
          winningHlc: hlcAt(9_000, "M2ZP"),
        },
      ],
    });

    const row = await superPool.query(
      "SELECT name, level_order, version FROM classes WHERE id = $1",
      [CLASS_NEW],
    );
    expect(row.rows[0]).toMatchObject({
      name: "Set By Dev2",
      level_order: 9,
      version: 4,
    });

    const conflicts = await superPool.query(
      `SELECT table_name, entity_id, field, losing_value, losing_hlc, winning_hlc,
              losing_mutation_device_id, losing_mutation_id
         FROM sync_conflicts WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(conflicts.rowCount).toBe(1);
    expect(conflicts.rows[0]).toMatchObject({
      table_name: "classes",
      entity_id: CLASS_NEW,
      field: "name",
      losing_value: "Set By Dev1",
      losing_hlc: hlcAt(8_000, "K7QX"),
      winning_hlc: hlcAt(9_000, "M2ZP"),
      losing_mutation_device_id: adminDev1.deviceId,
      losing_mutation_id: "4",
    });
  });

  it("the NEWER capture wins the same field in the other direction", async () => {
    const response = await applyPush(
      token(ADMIN_USER, "admin", adminDev1.deviceId),
      pushRequest(adminDev1.deviceId, [
        {
          mutationId: 5,
          type: "master.update",
          args: {
            table: "classes",
            id: CLASS_NEW,
            baseVersion: 1, // stale — forces the per-field HLC path
            changedFields: { name: "Final Name" },
          },
          hlc: hlcAt(10_000, "K7QX"),
          entityIds: [CLASS_NEW],
        },
      ]),
      "req_lww3",
    );
    expect(response.results[0]?.status).toBe("applied");
    expect(response.results[0]).not.toHaveProperty("conflicts");

    const row = await superPool.query(
      "SELECT name FROM classes WHERE id = $1",
      [CLASS_NEW],
    );
    expect(row.rows[0]).toMatchObject({ name: "Final Name" });
  });
});

describe("failure handling (§9)", () => {
  const adminToken = () => token(ADMIN_USER, "admin", adminDev1.deviceId);

  it("clock skew > 24h → terminal SYNC_CLOCK_SKEW dead letter, watermark advances", async () => {
    const skewed = encodeHlc({
      physical: Date.now() + 25 * 60 * 60 * 1000,
      logical: 0,
      deviceId: "K7QX",
    });
    const response = await applyPush(
      adminToken(),
      pushRequest(adminDev1.deviceId, [
        {
          mutationId: 6,
          type: "master.update",
          args: {
            table: "classes",
            id: CLASS_NEW,
            baseVersion: 5,
            changedFields: { name: "From The Future" },
          },
          hlc: skewed,
          entityIds: [CLASS_NEW],
        },
      ]),
      "req_skew",
    );
    expect(response.lastMutationId).toBe(6);
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "SYNC_CLOCK_SKEW" },
    });
    const dead = await superPool.query(
      "SELECT error_code FROM sync_dead_letters WHERE device_id = $1",
      [adminDev1.deviceId],
    );
    expect(dead.rows).toEqual([{ error_code: "SYNC_CLOCK_SKEW" }]);
    // The rejected edit never touched the row.
    const row = await superPool.query("SELECT name FROM classes WHERE id = $1", [
      CLASS_NEW,
    ]);
    expect(row.rows[0]).toMatchObject({ name: "Final Name" });
  });

  it("unknown type → SYNC_SUPERSEDED; dependents park by entityIds; unrelated continue", async () => {
    const response = await applyPush(
      adminToken(),
      pushRequest(adminDev1.deviceId, [
        {
          mutationId: 7,
          type: "ghosts.summon",
          args: { anything: true },
          hlc: hlcAt(11_000),
          entityIds: [POISON_ENTITY],
        },
        {
          // Valid payload, but it touches the poisoned entity → parked.
          mutationId: 8,
          type: "master.create",
          args: { table: "subjects", id: SUBJECT_PARKED, data: { name: "Biology", code: "BIO" } },
          hlc: hlcAt(12_000),
          entityIds: [POISON_ENTITY, SUBJECT_PARKED],
        },
        {
          // Unrelated mutation keeps flowing — the queue never wedges.
          mutationId: 9,
          type: "master.create",
          args: { table: "subjects", id: SUBJECT_CHEM, data: { name: "Chemistry", code: "CHEM" } },
          hlc: hlcAt(13_000),
          entityIds: [SUBJECT_CHEM],
        },
      ]),
      "req_poison",
    );

    expect(response.lastMutationId).toBe(9);
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "SYNC_SUPERSEDED" },
    });
    expect(response.results[1]).toMatchObject({
      status: "rejected",
      error: { code: "SYNC_PARKED" },
    });
    expect(response.results[2]).toMatchObject({
      status: "applied",
      effects: { rowVersions: ["1004"] },
    });

    const parked = await superPool.query(
      "SELECT count(*)::int AS n FROM subjects WHERE id = $1",
      [SUBJECT_PARKED],
    );
    expect((parked.rows[0] as { n: number }).n).toBe(0);

    const dead = await superPool.query(
      `SELECT error_code, parked_entity_ids FROM sync_dead_letters
        WHERE device_id = $1 ORDER BY created_at`,
      [adminDev1.deviceId],
    );
    expect(dead.rows.map((r) => (r as { error_code: string }).error_code)).toEqual([
      "SYNC_CLOCK_SKEW",
      "SYNC_SUPERSEDED",
      "SYNC_PARKED",
    ]);
    expect(
      (dead.rows[1] as { parked_entity_ids: string[] }).parked_entity_ids,
    ).toEqual([POISON_ENTITY]);
  });
});

describe("pull: global cursor stream + role buckets", () => {
  it("admin delta pull pages by row_version across tables", async () => {
    const page1 = await pullChanges(
      token(ADMIN_USER, "admin", adminDev1.deviceId),
      pullRequest(adminDev1.deviceId, "997", { limit: 2 }),
      "req_pull1",
    );
    // Current rows past 997: PHY(999), CLASS_NEW(1003), CHEM(1004).
    expect(page1.hasMore).toBe(true);
    expect(page1.cursor).toBe("1003");
    expect(page1.resetBuckets).toEqual([]);
    expect(page1.lastMutationId).toBe(9);
    expect(page1.changes["subjects"]?.map((r) => r.id)).toEqual([SUBJECT_PHY]);
    expect(page1.changes["classes"]?.map((r) => r.id)).toEqual([CLASS_NEW]);

    // Pull ships the CURRENT row image (after every merge above).
    const clsRow = page1.changes["classes"]?.[0];
    expect(clsRow).toMatchObject({
      institute_id: INSTITUTE,
      name: "Final Name",
      level_order: 9,
      row_version: "1003",
      deleted_at: null,
    });
    expect(clsRow?.field_hlc).toMatchObject({ name: hlcAt(10_000, "K7QX") });

    const page2 = await pullChanges(
      token(ADMIN_USER, "admin", adminDev1.deviceId),
      pullRequest(adminDev1.deviceId, page1.cursor),
      "req_pull2",
    );
    expect(page2.hasMore).toBe(false);
    expect(page2.cursor).toBe("1004");
    expect(page2.changes["subjects"]?.map((r) => r.id)).toEqual([SUBJECT_CHEM]);
  });

  it("teacher bucket: scoped rows, own teacher row, NO fee tables", async () => {
    const response = await pullChanges(
      token(TEACHER_USER, "teacher", teacherDev.deviceId),
      pullRequest(teacherDev.deviceId, "0"),
      "req_pull_teacher",
    );
    expect(response.changes["fee_payments"]).toBeUndefined();
    expect(response.changes["classes"]?.map((r) => r.id).sort()).toEqual(
      [CLASS_FIX, CLASS_NEW].sort(),
    );
    expect(response.changes["teachers"]?.map((r) => r.id)).toEqual([TEACHER_FIX]);
    expect(response.changes["students"]?.map((r) => r.id)).toEqual([STUDENT_FIX]);
    expect(response.changes["enrollments"]?.map((r) => r.id)).toEqual([
      ENROLLMENT_FIX,
    ]);
  });

  it("receptionist bucket: institute-wide fees, NO teacher/marks tables", async () => {
    const response = await pullChanges(
      token(REC_USER, "receptionist", recDev.deviceId),
      pullRequest(recDev.deviceId, "0"),
      "req_pull_rec",
    );
    expect(response.changes["fee_payments"]?.map((r) => r.id)).toEqual([
      PAYMENT_FIX,
    ]);
    expect(response.changes["fee_payments"]?.[0]).toMatchObject({
      amount_paisa: "350000",
      method: "cash",
    });
    expect(response.changes["teachers"]).toBeUndefined();
    expect(response.changes["teacher_assignments"]).toBeUndefined();
    expect(response.changes["salary_payslips"]).toBeUndefined();
  });

  it("tombstones ship as row images with deleted_at set", async () => {
    await superPool.query(
      `UPDATE subjects SET deleted_at = now(), row_version = 1005, version = version + 1
        WHERE id = $1`,
      [SUBJECT_PHY],
    );
    await superPool.query(
      "UPDATE institute_sync_counters SET last_version = 1005 WHERE institute_id = $1",
      [INSTITUTE],
    );

    const response = await pullChanges(
      token(ADMIN_USER, "admin", adminDev1.deviceId),
      pullRequest(adminDev1.deviceId, "1004"),
      "req_pull_tomb",
    );
    expect(response.cursor).toBe("1005");
    const tombstone = response.changes["subjects"]?.[0];
    expect(tombstone?.id).toBe(SUBJECT_PHY);
    expect(tombstone?.deleted_at).toBeTruthy();
  });

  it("stale scopeVersion → resetBuckets (no deltas alongside a reset)", async () => {
    await superPool.query(
      "UPDATE sync_scope_versions SET scope_version = 2 WHERE user_id = $1",
      [TEACHER_USER],
    );
    const response = await pullChanges(
      token(TEACHER_USER, "teacher", teacherDev.deviceId),
      pullRequest(teacherDev.deviceId, "0", { scopeVersion: 1 }),
      "req_pull_scope",
    );
    expect(response.scopeVersion).toBe(2);
    expect(response.resetBuckets.length).toBeGreaterThan(0);
    expect(response.resetBuckets).toContain("students");
    expect(response.resetBuckets).not.toContain("fee_payments");
    expect(response.changes).toEqual({});
    expect(response.cursor).toBe("0");
  });

  it("stale epoch → full re-bootstrap signal", async () => {
    await superPool.query(
      "UPDATE institute_sync_counters SET epoch = 2 WHERE institute_id = $1",
      [INSTITUTE],
    );
    const response = await pullChanges(
      token(ADMIN_USER, "admin", adminDev1.deviceId),
      pullRequest(adminDev1.deviceId, "1005", { epoch: 1 }),
      "req_pull_epoch",
    );
    expect(response.epoch).toBe(2);
    // Admin: every synced table (pinned to the live catalog — 37 Stage-C
    // tables + the teachers module's 3 ratified satellite tables).
    expect(response.resetBuckets.length).toBe(SYNC_TABLES.length);
    expect(response.changes).toEqual({});
  });
});

describe("bootstrap", () => {
  it("pages a bucket table with startCursor; tombstones excluded", async () => {
    const response = await bootstrapTable(
      token(TEACHER_USER, "teacher", teacherDev.deviceId),
      BootstrapRequestSchema.parse({
        deviceId: teacherDev.deviceId,
        schemaVersion: 2,
        clientBuild: BUILD,
        table: "subjects",
        page: 0,
      }),
      "req_boot1",
    );
    expect(response.table).toBe("subjects");
    expect(response.hasMore).toBe(false);
    expect(response.startCursor).toBe("1005");
    expect(response.epoch).toBe(2);
    const ids = response.rows.map((r) => r.id);
    expect(ids).toContain(SUBJECT_FIX);
    expect(ids).toContain(SUBJECT_CHEM);
    expect(ids).not.toContain(SUBJECT_PHY); // soft-deleted → not in snapshots
  });

  it("tables outside the role bucket are a deterministic 403", async () => {
    const error = await expectAppError(
      bootstrapTable(
        token(TEACHER_USER, "teacher", teacherDev.deviceId),
        BootstrapRequestSchema.parse({
          deviceId: teacherDev.deviceId,
          schemaVersion: 2,
          clientBuild: BUILD,
          table: "fee_payments",
          page: 0,
        }),
        "req_boot2",
      ),
    );
    expect(error.code).toBe("PERM_FORBIDDEN");
    expect(error.status).toBe(403);
  });

  it("unknown tables reject as VAL_UNKNOWN_SYNC_TABLE", async () => {
    const error = await expectAppError(
      bootstrapTable(
        token(ADMIN_USER, "admin", adminDev1.deviceId),
        BootstrapRequestSchema.parse({
          deviceId: adminDev1.deviceId,
          schemaVersion: 2,
          clientBuild: BUILD,
          table: "audit_logs",
          page: 0,
        }),
        "req_boot3",
      ),
    );
    expect(error.code).toBe("VAL_UNKNOWN_SYNC_TABLE");
  });
});

describe("device revocation", () => {
  it("a revoked device gets 401 SYNC_DEVICE_REVOKED on any sync call", async () => {
    await superPool.query(
      "UPDATE sync_devices SET revoked_at = now() WHERE id = $1",
      [adminDev2.deviceId],
    );
    const error = await expectAppError(
      pullChanges(
        token(ADMIN_USER, "admin", adminDev2.deviceId),
        pullRequest(adminDev2.deviceId, "0", { epoch: 2 }),
        "req_revoked",
      ),
    );
    expect(error.code).toBe("SYNC_DEVICE_REVOKED");
    expect(error.status).toBe(401);
  });
});
