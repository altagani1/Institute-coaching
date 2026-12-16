import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppError } from "@/lib/errors";
import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  BootstrapRequestSchema,
  DEVICE_CODE_PATTERN,
  MUTATION_TYPES,
  PullRequestSchema,
  PushRequestSchema,
  toRowVersionString,
  type OutboxMutation,
  type PullResponse,
  type PushResponse,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import {
  getSyncState,
  MIRROR_TABLE_NAMES,
  mirrorTable,
  setSyncState,
  type MirrorTableName,
  type OfflineDb,
} from "@/offline/db";
import { initialHlcString } from "@/offline/device";
import {
  enqueueMutation,
  pruneAcked,
  takePushBatch,
  toWireMutation,
} from "@/offline/outbox";
import { createTestDb, seedSession } from "@/offline/test-kit";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { bootstrapTable } from "@/server/services/sync/bootstrap";
import { bucketTablesForRole } from "@/server/services/sync/buckets";
import { registerDevice } from "@/server/services/sync/device";
import { pullChanges } from "@/server/services/sync/pull";
import { applyPush } from "@/server/services/sync/push";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * WALKING SKELETON (roadmap step 30): the `classes` entity syncing
 * end-to-end across TWO SIMULATED DEVICES — each device is a REAL client
 * core (Dexie on fake-indexeddb: `enqueueMutation` → outbox → `takePushBatch`
 * → `toWireMutation`) pushed through the REAL server stack (`applyPush` →
 * handler registry → rebase handlers → Postgres with RLS live) and pulled
 * back (`pullChanges`/`bootstrapTable` → Dexie mirror), with only HTTP
 * removed. This is the one suite where a client/server wire-contract drift
 * has nowhere to hide — it is what caught the `master.create`
 * `{table,row}` vs `{table,id,data}` args mismatch fixed in this stage.
 *
 * Tests are ORDER-DEPENDENT (device watermarks, cursors and mirrors are the
 * running fixture) — vitest runs them serially within the file.
 */

const INSTITUTE = "0197c100-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c100-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c100-0000-7000-8000-0000000000e2";

// Background fixtures at row_versions ≤ 997 (the seeded counter value).
const STUDENT_FIX = "0197c100-0000-7000-8000-0000000000d1";
const PAYMENT_FIX = "0197c100-0000-7000-8000-0000000000d2";
const FIX_HLC = "0000000000000-0000-FIX";

// Entities minted by the devices (client-side UUIDv7, ADR-3).
const CLASS_ID = newId();
const SECTION_ID = newId();
const SUBJECT_ID = newId();
const POISON_ENTITY = "0197c100-0000-7000-8000-0000000000f9";

const BUILD = "2026.07.26-1";
/** Envelope schemaVersion (MIN_CLIENT_SCHEMA is pinned to 2 in beforeAll). */
const SCHEMA = 2;

/** Capture-time base: one hour ago — past-dated HLCs are legitimate (§9). */
const T0 = Date.now() - 60 * 60 * 1000;

let superPool: Pool;

/** One simulated device: real client Dexie core + its server registration. */
interface SimDevice {
  db: OfflineDb;
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
}

let deviceA: SimDevice;
let deviceB: SimDevice;

// Wire batches retained for the idempotent-replay test.
let firstBatchWire: OutboxMutation[] = [];
let lwwBatchWire: OutboxMutation[] = [];
let hlcAUpdate = "";
let hlcBUpdate = "";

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
    sessionId: "sess-skeleton",
    jti: "jti-skeleton",
  };
}

function isMirrorName(table: string): table is MirrorTableName {
  return (MIRROR_TABLE_NAMES as readonly string[]).includes(table);
}

/** The client half of register-device (mirrors src/offline/device.ts). */
async function initClientSyncState(
  db: OfflineDb,
  reg: RegisterDeviceResponse,
): Promise<void> {
  await db.transaction("rw", db.sync_state, async () => {
    await setSyncState(db, "deviceId", reg.deviceId);
    await setSyncState(db, "deviceCode", reg.deviceCode);
    await setSyncState(db, "scopeVersion", reg.scopeVersion);
    await setSyncState(db, "epoch", reg.epoch);
    await setSyncState(db, "schemaVersion", SCHEMA);
    await setSyncState(db, "cursor", toRowVersionString(0n));
    await setSyncState(db, "lastServerAck", 0);
    await setSyncState(db, "localReceiptSeq", 0);
    await setSyncState(db, "hlcState", initialHlcString(reg.deviceCode));
    await setSyncState(db, "sentinel", true);
  });
}

async function simDevice(
  userId: string,
  role: DeviceTokenContext["role"],
  requestId: string,
): Promise<SimDevice> {
  const reg = await registerDevice(
    token(userId, role),
    { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
    requestId,
  );
  const db = createTestDb();
  await initClientSyncState(db, reg);
  await seedSession(db, { userId, instituteId: INSTITUTE, role });
  return { db, reg, token: token(userId, role, reg.deviceId) };
}

/** Push the device's queued outbox through the real server core. */
async function pushOutbox(
  device: SimDevice,
  requestId: string,
): Promise<{ response: PushResponse; wire: OutboxMutation[] }> {
  const batch = await takePushBatch(device.db);
  const wire = batch.map(toWireMutation);
  const response = await applyPush(
    device.token,
    PushRequestSchema.parse({
      deviceId: device.reg.deviceId,
      schemaVersion: SCHEMA,
      clientBuild: BUILD,
      mutations: wire,
    }),
    requestId,
  );
  await pruneAcked(device.db, response.lastMutationId);
  return { response, wire };
}

/** Apply a pull page + persist the cursor in ONE Dexie tx (§5, crash-safe). */
async function applyPullPage(db: OfflineDb, response: PullResponse): Promise<void> {
  const tables = Object.keys(response.changes).filter(isMirrorName);
  await db.transaction(
    "rw",
    [...tables.map((table) => mirrorTable(db, table)), db.sync_state],
    async () => {
      for (const table of tables) {
        const rows = response.changes[table] ?? [];
        await mirrorTable(db, table).bulkPut(rows);
      }
      await setSyncState(db, "cursor", response.cursor);
    },
  );
}

/** Delta pull from the device's persisted cursor, applied to its mirror. */
async function pullAndApply(
  device: SimDevice,
  requestId: string,
): Promise<PullResponse> {
  const cursor =
    (await getSyncState(device.db, "cursor")) ?? toRowVersionString(0n);
  const response = await pullChanges(
    device.token,
    PullRequestSchema.parse({
      deviceId: device.reg.deviceId,
      schemaVersion: SCHEMA,
      clientBuild: BUILD,
      cursor,
      scopeVersion: 1,
      epoch: 1,
    }),
    requestId,
  );
  await applyPullPage(device.db, response);
  return response;
}

async function expectAppError(promise: Promise<unknown>): Promise<AppError> {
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
     VALUES ($1, 'Skeleton Institute', 'walking-skeleton', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  // Mirrors the seeded demo counter (last_version 997) — pushes start at 998.
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@skeleton.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@skeleton.itest", "Teacher"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }
  // A fee payment in the background so "teacher pulls NO fee tables" bites.
  await superPool.query(
    `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                           updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Sana Tariq', 'female', $3, $3, 1, 5, $4)`,
    [STUDENT_FIX, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO fee_payments (id, institute_id, student_id, amount_paisa, method,
                               collected_at, created_at, updated_at, version,
                               row_version, hlc)
     VALUES ($1, $2, $3, 500000, 'cash'::payment_method, $4, $4, $4, 1, 6, $5)`,
    [PAYMENT_FIX, INSTITUTE, STUDENT_FIX, now, FIX_HLC],
  );
});

afterAll(async () => {
  deviceA?.db.close();
  deviceB?.db.close();
  await superPool.end();
});

describe("walking skeleton: classes across two devices", () => {
  it("device A registers and initializes its local sync state", async () => {
    deviceA = await simDevice(ADMIN_USER, "admin", "req_ws_regA");
    expect(deviceA.reg.deviceCode).toMatch(DEVICE_CODE_PATTERN);
    expect(deviceA.reg.epoch).toBe(1);
    expect(await getSyncState(deviceA.db, "deviceId")).toBe(deviceA.reg.deviceId);
    expect(await getSyncState(deviceA.db, "cursor")).toBe("0");
    expect(await getSyncState(deviceA.db, "sentinel")).toBe(true);
  });

  it("device A bootstraps its role buckets into the Dexie mirror", async () => {
    const tables = bucketTablesForRole("admin").filter(isMirrorName);
    expect(tables.length).toBeGreaterThan(30); // admin: (almost) full mirror
    let startCursor: string | undefined;
    for (const table of tables) {
      let page = 0;
      let hasMore = true;
      while (hasMore) {
        const response = await bootstrapTable(
          deviceA.token,
          BootstrapRequestSchema.parse({
            deviceId: deviceA.reg.deviceId,
            schemaVersion: SCHEMA,
            clientBuild: BUILD,
            table,
            page,
          }),
          `req_ws_boot_${table}_${page}`,
        );
        await mirrorTable(deviceA.db, table).bulkPut(
          response.rows,
        );
        // Every table snapshots against the same counter — one cursor.
        expect(response.startCursor).toBe(startCursor ?? response.startCursor);
        startCursor = response.startCursor;
        hasMore = response.hasMore;
        page += 1;
      }
    }
    expect(startCursor).toBe("997");
    await setSyncState(deviceA.db, "cursor", toRowVersionString(997n));

    // The background fixtures arrived in the mirror.
    expect(await deviceA.db.students.get(STUDENT_FIX)).toMatchObject({
      full_name: "Sana Tariq",
      row_version: "5",
    });
    expect(await deviceA.db.fee_payments.get(PAYMENT_FIX)).toMatchObject({
      amount_paisa: "500000",
    });
  });

  it("device A captures class '11th' + section 'A' offline through the real outbox", async () => {
    const created = await enqueueMutation(deviceA.db, {
      type: MUTATION_TYPES.masterCreate,
      args: { table: "classes", id: CLASS_ID, data: { name: "11th", level_order: 11 } },
      entityIds: [CLASS_ID],
      now: () => T0 + 1_000,
    });
    expect(created).toMatchObject({ mutationId: 1, status: "pending" });

    const section = await enqueueMutation(deviceA.db, {
      type: MUTATION_TYPES.masterCreate,
      args: {
        table: "sections",
        id: SECTION_ID,
        data: { class_id: CLASS_ID, name: "A" },
      },
      entityIds: [SECTION_ID, CLASS_ID],
      now: () => T0 + 2_000,
    });
    expect(section.mutationId).toBe(2);

    // Optimistic rows render immediately (05 §5.3) — _pending until pull.
    expect(await deviceA.db.classes.get(CLASS_ID)).toMatchObject({
      name: "11th",
      level_order: 11,
      _pending: true,
    });
    expect(await deviceA.db.sections.get(SECTION_ID)).toMatchObject({
      name: "A",
      class_id: CLASS_ID,
      _pending: true,
    });
  });

  it("device A pushes: rows land with gap-free row_versions and sync audits", async () => {
    const { response, wire } = await pushOutbox(deviceA, "req_ws_pushA1");
    firstBatchWire = wire;

    expect(response.lastMutationId).toBe(2);
    expect(response.results).toEqual([
      expect.objectContaining({
        mutationId: 1,
        status: "applied",
        effects: { rowVersions: ["998"] },
      }),
      expect.objectContaining({
        mutationId: 2,
        status: "applied",
        effects: { rowVersions: ["999"] },
      }),
    ]);

    const cls = await superPool.query(
      "SELECT name, level_order, version, row_version, field_hlc FROM classes WHERE id = $1",
      [CLASS_ID],
    );
    expect(cls.rows[0]).toMatchObject({
      name: "11th",
      level_order: 11,
      version: 1,
      row_version: "998",
    });
    expect(
      (cls.rows[0] as { field_hlc: Record<string, string> }).field_hlc,
    ).toMatchObject({ name: wire[0]?.hlc, level_order: wire[0]?.hlc });
    const sec = await superPool.query(
      "SELECT class_id, name, version, row_version FROM sections WHERE id = $1",
      [SECTION_ID],
    );
    expect(sec.rows[0]).toMatchObject({
      class_id: CLASS_ID,
      name: "A",
      version: 1,
      row_version: "999",
    });

    // Every applied mutation is audited with source:'sync' (§5).
    const audits = await superPool.query(
      `SELECT action FROM audit_logs
        WHERE institute_id = $1 AND source = 'sync' ORDER BY action`,
      [INSTITUTE],
    );
    expect(audits.rows).toEqual([
      { action: "classes.class.created" },
      { action: "classes.section.created" },
    ]);

    // Acked entries are pruned — the outbox drains to empty.
    expect(await deviceA.db.outbox.count()).toBe(0);
  });

  it("device A pulls its own writes back in canonical form (drops _pending)", async () => {
    const response = await pullAndApply(deviceA, "req_ws_pullA1");
    expect(response.cursor).toBe("999");
    expect(response.lastMutationId).toBe(2);

    const cls = await deviceA.db.classes.get(CLASS_ID);
    expect(cls).toMatchObject({
      name: "11th",
      version: 1,
      row_version: "998",
      institute_id: INSTITUTE,
    });
    expect(cls?._pending).toBeUndefined();
    expect(cls?._hlc).toBeUndefined();
    expect(await getSyncState(deviceA.db, "cursor")).toBe("999");
  });

  it("device B registers, pulls from 0, and sees A's rows", async () => {
    deviceB = await simDevice(ADMIN_USER, "admin", "req_ws_regB");
    expect(deviceB.reg.deviceCode).not.toBe(deviceA.reg.deviceCode);

    const response = await pullAndApply(deviceB, "req_ws_pullB1");
    expect(response.cursor).toBe("999");
    expect(response.changes["classes"]?.map((r) => r.id)).toEqual([CLASS_ID]);
    expect(response.changes["sections"]?.map((r) => r.id)).toEqual([SECTION_ID]);
    // Admin bucket carries the fee fixture — the teacher contrast case later.
    expect(response.changes["fee_payments"]?.map((r) => r.id)).toEqual([
      PAYMENT_FIX,
    ]);

    expect(await deviceB.db.classes.get(CLASS_ID)).toMatchObject({
      name: "11th",
      version: 1,
    });
  });

  it("concurrent rename: B (later HLC) pushes FIRST, A (earlier HLC) pushes AFTER — HLC wins, not arrival", async () => {
    // B captures at T0+9s…
    const bUpdate = await enqueueMutation(deviceB.db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "classes",
        id: CLASS_ID,
        baseVersion: 1,
        changedFields: { name: "11th Premier" },
      },
      entityIds: [CLASS_ID],
      now: () => T0 + 9_000,
    });
    hlcBUpdate = bUpdate.hlc;
    // …A captures EARLIER, at T0+8s.
    const aUpdate = await enqueueMutation(deviceA.db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "classes",
        id: CLASS_ID,
        baseVersion: 1,
        changedFields: { name: "11th Standard" },
      },
      entityIds: [CLASS_ID],
      now: () => T0 + 8_000,
    });
    hlcAUpdate = aUpdate.hlc;
    expect(aUpdate.mutationId).toBe(3); // auto-increment never reuses ids
    expect(hlcAUpdate < hlcBUpdate).toBe(true); // encoded HLCs sort

    // B pushes first: fast path (baseVersion == version).
    const bPush = await pushOutbox(deviceB, "req_ws_pushB_lww");
    expect(bPush.response.results[0]).toMatchObject({
      status: "applied",
      effects: { rowVersions: ["1000"] },
    });

    // A pushes after: stale baseVersion → per-field HLC merge → A loses.
    const aPush = await pushOutbox(deviceA, "req_ws_pushA_lww");
    lwwBatchWire = aPush.wire;
    expect(aPush.response.results[0]).toMatchObject({
      mutationId: 3,
      status: "applied", // partially-applied (here: zero fields) is still applied
      effects: { rowVersions: [] },
      conflicts: [
        {
          table: "classes",
          entityId: CLASS_ID,
          field: "name",
          losingHlc: hlcAUpdate,
          winningHlc: hlcBUpdate,
        },
      ],
    });

    // Final name is B's — decided by HLC, not by arrival order.
    const row = await superPool.query(
      "SELECT name, version, field_hlc FROM classes WHERE id = $1",
      [CLASS_ID],
    );
    expect(row.rows[0]).toMatchObject({ name: "11th Premier", version: 2 });
    expect(
      (row.rows[0] as { field_hlc: Record<string, string> }).field_hlc["name"],
    ).toBe(hlcBUpdate);

    // The loser is archived in sync_conflicts, attributed to A's mutation.
    const conflicts = await superPool.query(
      `SELECT table_name, entity_id, field, losing_value, losing_hlc,
              winning_hlc, losing_mutation_device_id, losing_mutation_id
         FROM sync_conflicts WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(conflicts.rowCount).toBe(1);
    expect(conflicts.rows[0]).toMatchObject({
      table_name: "classes",
      entity_id: CLASS_ID,
      field: "name",
      losing_value: "11th Standard",
      losing_hlc: hlcAUpdate,
      winning_hlc: hlcBUpdate,
      losing_mutation_device_id: deviceA.reg.deviceId,
      losing_mutation_id: "3",
    });
  });

  it("both devices pull and their mirrors converge on the winner", async () => {
    await pullAndApply(deviceA, "req_ws_pullA2");
    await pullAndApply(deviceB, "req_ws_pullB2");

    const mirrorA = await deviceA.db.classes.get(CLASS_ID);
    const mirrorB = await deviceB.db.classes.get(CLASS_ID);
    expect(mirrorA?.name).toBe("11th Premier");
    expect(mirrorA).toEqual(mirrorB); // byte-identical canonical row images
    expect(mirrorA?._pending).toBeUndefined(); // A's losing optimistic row replaced
    expect(mirrorA?.version).toBe(2);
    expect(mirrorA?.row_version).toBe("1000");
  });

  it("duplicate re-push of A's batches returns the stored results verbatim (idempotent)", async () => {
    const response = await applyPush(
      deviceA.token,
      PushRequestSchema.parse({
        deviceId: deviceA.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: [...firstBatchWire, ...lwwBatchWire],
      }),
      "req_ws_replay",
    );
    expect(response.lastMutationId).toBe(3); // watermark unmoved
    expect(response.results).toEqual([
      expect.objectContaining({
        mutationId: 1,
        status: "skipped",
        effects: { rowVersions: ["998"] }, // SAME server-assigned values
      }),
      expect.objectContaining({
        mutationId: 2,
        status: "skipped",
        effects: { rowVersions: ["999"] },
      }),
      expect.objectContaining({
        mutationId: 3,
        status: "skipped",
        conflicts: [expect.objectContaining({ field: "name" })],
      }),
    ]);
    // Nothing re-applied.
    const row = await superPool.query(
      "SELECT name, version FROM classes WHERE id = $1",
      [CLASS_ID],
    );
    expect(row.rows[0]).toMatchObject({ name: "11th Premier", version: 2 });
    const count = await superPool.query(
      "SELECT count(*)::int AS n FROM classes WHERE id = $1",
      [CLASS_ID],
    );
    expect((count.rows[0] as { n: number }).n).toBe(1);
  });

  it("a gap in the mutation sequence 409s with the expected id", async () => {
    const error = await expectAppError(
      applyPush(
        deviceA.token,
        PushRequestSchema.parse({
          deviceId: deviceA.reg.deviceId,
          schemaVersion: SCHEMA,
          clientBuild: BUILD,
          mutations: [
            {
              mutationId: 10, // watermark is 3 → expected 4
              type: "master.update",
              opSchema: 1,
              hlc: encodeHlc({
                physical: T0 + 10_000,
                logical: 0,
                deviceId: deviceA.reg.deviceCode,
              }),
              args: {
                table: "classes",
                id: CLASS_ID,
                baseVersion: 2,
                changedFields: { name: "Skipped Ahead" },
              },
              entityIds: [CLASS_ID],
              enqueuedAt: new Date(T0 + 10_000).toISOString(),
            },
          ],
        }),
        "req_ws_gap",
      ),
    );
    expect(error.code).toBe("SYNC_SEQUENCE_GAP");
    expect(error.status).toBe(409);
    expect(error.details).toEqual({ expected: 4 });
  });

  it("a poison mutation dead-letters and the NEXT mutation still applies (watermark advances)", async () => {
    // Unknown types cannot even enter the real outbox (enqueue validates) —
    // constructed at the wire level, as a buggy/foreign client would send.
    const response = await applyPush(
      deviceB.token,
      PushRequestSchema.parse({
        deviceId: deviceB.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: [
          {
            mutationId: 2, // B's watermark is 1
            type: "ghosts.summon",
            opSchema: 1,
            hlc: encodeHlc({
              physical: T0 + 11_000,
              logical: 0,
              deviceId: deviceB.reg.deviceCode,
            }),
            args: { anything: true },
            entityIds: [POISON_ENTITY],
            enqueuedAt: new Date(T0 + 11_000).toISOString(),
          },
          {
            mutationId: 3,
            type: "master.create",
            opSchema: 1,
            hlc: encodeHlc({
              physical: T0 + 12_000,
              logical: 0,
              deviceId: deviceB.reg.deviceCode,
            }),
            args: { table: "subjects", id: SUBJECT_ID, data: { name: "Physics", code: "PHY" } },
            entityIds: [SUBJECT_ID],
            enqueuedAt: new Date(T0 + 12_000).toISOString(),
          },
        ],
      }),
      "req_ws_poison",
    );

    expect(response.lastMutationId).toBe(3); // advanced PAST the poison
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "SYNC_SUPERSEDED" },
    });
    expect(response.results[1]).toMatchObject({
      status: "applied",
      effects: { rowVersions: ["1001"] },
    });

    const dead = await superPool.query(
      "SELECT error_code, parked_entity_ids FROM sync_dead_letters WHERE device_id = $1",
      [deviceB.reg.deviceId],
    );
    expect(dead.rows).toEqual([
      { error_code: "SYNC_SUPERSEDED", parked_entity_ids: [POISON_ENTITY] },
    ]);
    const subject = await superPool.query(
      "SELECT name, code FROM subjects WHERE id = $1",
      [SUBJECT_ID],
    );
    expect(subject.rows[0]).toMatchObject({ name: "Physics", code: "PHY" });
  });

  it("a teacher-role device pulls classes but NO fee tables", async () => {
    const reg = await registerDevice(
      token(TEACHER_USER, "teacher"),
      { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
      "req_ws_regT",
    );
    const teacherToken = token(TEACHER_USER, "teacher", reg.deviceId);

    const response = await pullChanges(
      teacherToken,
      PullRequestSchema.parse({
        deviceId: reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        cursor: "0",
        scopeVersion: 1,
        epoch: 1,
      }),
      "req_ws_pullT",
    );
    expect(response.changes["classes"]?.map((r) => r.id)).toEqual([CLASS_ID]);
    expect(response.changes["sections"]?.map((r) => r.id)).toEqual([SECTION_ID]);
    expect(response.changes["subjects"]?.map((r) => r.id)).toEqual([SUBJECT_ID]);
    // The fee fixture exists (admins pulled it above) — teachers never see it.
    expect(response.changes["fee_payments"]).toBeUndefined();
    expect(response.changes["fee_invoices"]).toBeUndefined();
    expect(response.changes["expense_vouchers"]).toBeUndefined();
  });

  it("426 SYNC_UPGRADE_REQUIRED when clientSchema is below MIN_CLIENT_SCHEMA", async () => {
    const error = await expectAppError(
      applyPush(
        deviceA.token,
        {
          ...PushRequestSchema.parse({
            deviceId: deviceA.reg.deviceId,
            schemaVersion: SCHEMA,
            clientBuild: BUILD,
            mutations: firstBatchWire,
          }),
          schemaVersion: 1,
        },
        "req_ws_426",
      ),
    );
    expect(error.code).toBe("SYNC_UPGRADE_REQUIRED");
    expect(error.status).toBe(426);
    expect(error.details).toMatchObject({ minSchemaVersion: 2 });
  });
});
