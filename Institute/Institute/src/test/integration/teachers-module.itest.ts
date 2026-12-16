import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Real client-side registrations (master whitelist incl. the teachers
// module's tables) — the same bootstrap the SyncProvider performs.
import "@/offline/bootstrap-registrations";

import { AppError } from "@/lib/errors";
import { encodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  MUTATION_TYPES,
  PullRequestSchema,
  PushRequestSchema,
  toRowVersionString,
  type PullResponse,
  type PushResponse,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  getSyncState,
  MIRROR_TABLE_NAMES,
  mirrorTable,
  setSyncState,
  type MirrorTableName,
  type OfflineDb,
} from "@/offline/db";
import { initialHlcString } from "@/offline/device";
import { enqueueMutation, pruneAcked, takePushBatch, toWireMutation } from "@/offline/outbox";
import { createTestDb, seedSession } from "@/offline/test-kit";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { registerDevice } from "@/server/services/sync/device";
import { pullChanges } from "@/server/services/sync/pull";
import { applyPush } from "@/server/services/sync/push";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * TEACHERS MODULE end-to-end (07 §4, module deliverable): create a teacher
 * OFFLINE through the real outbox (master.create with the sensitive-CNIC
 * seam), plus qualification and performance-note rows → push through the
 * real rebase machinery → pull the canonical images back. Then the SALARY
 * GATE bites end-to-end: a salary column smuggled into `master.update`
 * dead-letters, a non-admin salary-revision push is forbidden, and the
 * admin-gated `teacher_salary_revisions` whitelist applies + enforces its
 * natural key. Finally the role buckets: teacher/receptionist devices never
 * receive teacher-satellite tables.
 *
 * Tests are ORDER-DEPENDENT (device watermarks/cursors are the fixture).
 */

const INSTITUTE = "0197c200-0000-7000-8000-00000000000b";
const ADMIN_USER = "0197c200-0000-7000-8000-0000000000a1";
const TEACHER_USER = "0197c200-0000-7000-8000-0000000000a2";
const RECEPTIONIST_USER = "0197c200-0000-7000-8000-0000000000a3";

const TEACHER_ID = newId();
const QUALIFICATION_ID = newId();
const NOTE_ID = newId();
const REVISION_ID = newId();

const CNIC_PLAIN = "3520212345671";

const BUILD = "2026.07.26-1";
const SCHEMA = CLIENT_SCHEMA_VERSION;
const T0 = Date.now() - 60 * 60 * 1000;

let superPool: Pool;

interface SimDevice {
  db: OfflineDb;
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
}

let adminDevice: SimDevice;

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
    sessionId: "sess-teachers",
    jti: "jti-teachers",
  };
}

function isMirrorName(table: string): table is MirrorTableName {
  return (MIRROR_TABLE_NAMES as readonly string[]).includes(table);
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
  await seedSession(db, { userId, instituteId: INSTITUTE, role });
  return { db, reg, token: token(userId, role, reg.deviceId) };
}

async function pushOutbox(
  device: SimDevice,
  requestId: string,
): Promise<PushResponse> {
  const batch = await takePushBatch(device.db);
  const response = await applyPush(
    device.token,
    PushRequestSchema.parse({
      deviceId: device.reg.deviceId,
      schemaVersion: SCHEMA,
      clientBuild: BUILD,
      mutations: batch.map(toWireMutation),
    }),
    requestId,
  );
  await pruneAcked(device.db, response.lastMutationId);
  return response;
}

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
  const tables = Object.keys(response.changes).filter(isMirrorName);
  await device.db.transaction(
    "rw",
    [...tables.map((table) => mirrorTable(device.db, table)), device.db.sync_state],
    async () => {
      for (const table of tables) {
        await mirrorTable(device.db, table).bulkPut(response.changes[table] ?? []);
      }
      await setSyncState(device.db, "cursor", response.cursor);
    },
  );
  return response;
}

/** Wire-constructed mutation (what a raw client would send). */
function wireMutation(
  device: SimDevice,
  mutationId: number,
  type: string,
  args: unknown,
  entityIds: string[],
  atMs: number,
) {
  return {
    mutationId,
    type,
    opSchema: 1,
    hlc: encodeHlc({
      physical: atMs,
      logical: 0,
      deviceId: device.reg.deviceCode,
    }),
    args,
    entityIds,
    enqueuedAt: new Date(atMs).toISOString(),
  };
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA = String(SCHEMA);

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Teachers Institute', 'teachers-module', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@teachers.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@teachers.itest", "Teacher"],
    [RECEPTIONIST_USER, "receptionist", "reception@teachers.itest", "Reception"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }
});

afterAll(async () => {
  adminDevice?.db.close();
  await superPool.end();
});

describe("teachers module: offline create → push → pull, and the salary gate", () => {
  it("admin captures teacher + qualification + performance note OFFLINE via the real outbox", async () => {
    adminDevice = await simDevice(ADMIN_USER, "admin", "req_tch_regA");

    const created = await enqueueMutation(adminDevice.db, {
      type: MUTATION_TYPES.masterCreate,
      args: {
        table: "teachers",
        id: TEACHER_ID,
        data: {
          full_name: "Ayesha Khan",
          gender: "female",
          joining_date: "2026-03-01",
          phone_e164: "+923001234567",
          cnic: CNIC_PLAIN,
          experience_years: 6,
        },
      },
      entityIds: [TEACHER_ID],
      now: () => T0 + 1_000,
    });
    expect(created).toMatchObject({ mutationId: 1, status: "pending" });

    await enqueueMutation(adminDevice.db, {
      type: MUTATION_TYPES.masterCreate,
      args: {
        table: "teacher_qualifications",
        id: QUALIFICATION_ID,
        data: {
          teacher_id: TEACHER_ID,
          degree: "MSc Mathematics",
          institution: "Punjab University",
          year_completed: 2019,
        },
      },
      entityIds: [QUALIFICATION_ID, TEACHER_ID],
      now: () => T0 + 2_000,
    });
    await enqueueMutation(adminDevice.db, {
      type: MUTATION_TYPES.masterCreate,
      args: {
        table: "teacher_performance_notes",
        id: NOTE_ID,
        data: { teacher_id: TEACHER_ID, body: "Strong start in 9th A.", rating: 4 },
      },
      entityIds: [NOTE_ID, TEACHER_ID],
      now: () => T0 + 3_000,
    });

    // Optimistic rows render immediately (05 §5.3).
    expect(await adminDevice.db.teachers.get(TEACHER_ID)).toMatchObject({
      full_name: "Ayesha Khan",
      _pending: true,
    });
    expect(
      await adminDevice.db.teacher_qualifications.get(QUALIFICATION_ID),
    ).toMatchObject({ degree: "MSc Mathematics", _pending: true });
  });

  it("push applies all three; CNIC lands encrypted with a blind index; audits are masked", async () => {
    const response = await pushOutbox(adminDevice, "req_tch_pushA1");
    expect(response.lastMutationId).toBe(3);
    expect(response.results.map((r) => r.status)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    expect(response.results[0]).toMatchObject({
      status: "applied",
      effects: { rowVersions: ["998"] },
    });

    const teacher = await superPool.query(
      `SELECT employee_no, full_name, cnic_enc, cnic_hash, monthly_salary_paisa,
              employment_status, version, row_version, field_hlc
         FROM teachers WHERE id = $1`,
      [TEACHER_ID],
    );
    const row = teacher.rows[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      employee_no: null, // offline-provisional — allocated by the onboard SA
      full_name: "Ayesha Khan",
      employment_status: "active",
      monthly_salary_paisa: "0",
      version: 1,
      row_version: "998",
    });
    expect(String(row["cnic_enc"])).toMatch(/^v1\./);
    expect(String(row["cnic_enc"])).not.toContain(CNIC_PLAIN);
    expect(String(row["cnic_hash"])).toMatch(/^[0-9a-f]{64}$/);
    // The logical wire column carries the per-field HLC (merge key).
    expect(
      Object.keys(row["field_hlc"] as Record<string, string>),
    ).toContain("cnic");

    const qualification = await superPool.query(
      "SELECT teacher_id, degree, year_completed, row_version FROM teacher_qualifications WHERE id = $1",
      [QUALIFICATION_ID],
    );
    expect(qualification.rows[0]).toMatchObject({
      teacher_id: TEACHER_ID,
      degree: "MSc Mathematics",
      year_completed: 2019,
      row_version: "999",
    });

    const note = await superPool.query(
      "SELECT body, rating FROM teacher_performance_notes WHERE id = $1",
      [NOTE_ID],
    );
    expect(note.rows[0]).toMatchObject({ body: "Strong start in 9th A.", rating: 4 });

    // Audit trail: source 'sync', ADR-4 names, PII masked (04 §5).
    const audits = await superPool.query(
      `SELECT action, after->>'cnic' AS cnic FROM audit_logs
        WHERE institute_id = $1 AND source = 'sync' ORDER BY action`,
      [INSTITUTE],
    );
    expect(audits.rows.map((r: { action: string }) => r.action)).toEqual([
      "teachers.performance_note.created",
      "teachers.qualification.created",
      "teachers.teacher.created",
    ]);
    const teacherAudit = audits.rows.find(
      (r: { action: string }) => r.action === "teachers.teacher.created",
    ) as { cnic: string | null };
    expect(teacherAudit.cnic).toBe("•••••-•••••••-1");
  });

  it("pull returns canonical images (mask stays server-side only for audits; mirror gets the envelope)", async () => {
    const response = await pullAndApply(adminDevice, "req_tch_pullA1");
    expect(response.cursor).toBe("1000");

    const teacher = await adminDevice.db.teachers.get(TEACHER_ID);
    expect(teacher).toMatchObject({
      full_name: "Ayesha Khan",
      employee_no: null,
      version: 1,
      institute_id: INSTITUTE,
      joining_date: "2026-03-01", // civil, not an instant
    });
    expect(teacher?._pending).toBeUndefined();
    expect(String(teacher?.["cnic_enc"])).toMatch(/^v1\./); // never plaintext

    expect(
      await adminDevice.db.teacher_qualifications.get(QUALIFICATION_ID),
    ).toMatchObject({ degree: "MSc Mathematics", version: 1 });
    expect(
      await adminDevice.db.teacher_performance_notes.get(NOTE_ID),
    ).toMatchObject({ rating: 4 });
  });

  it("SALARY GATE: master.update carrying monthly_salary_paisa dead-letters deterministically", async () => {
    await enqueueMutation(adminDevice.db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "teachers",
        id: TEACHER_ID,
        baseVersion: 1,
        changedFields: { monthly_salary_paisa: "9900000" },
      },
      entityIds: [TEACHER_ID],
      now: () => T0 + 10_000,
    });
    const response = await pushOutbox(adminDevice, "req_tch_salary_smuggle");
    expect(response.lastMutationId).toBe(4); // watermark advances past the reject
    expect(response.results[0]).toMatchObject({
      mutationId: 4,
      status: "rejected",
      error: { code: "VAL_FIELD_NOT_WHITELISTED" },
    });

    const dead = await superPool.query(
      "SELECT error_code FROM sync_dead_letters WHERE device_id = $1",
      [adminDevice.reg.deviceId],
    );
    expect(dead.rows).toEqual([{ error_code: "VAL_FIELD_NOT_WHITELISTED" }]);
    const salary = await superPool.query(
      "SELECT monthly_salary_paisa FROM teachers WHERE id = $1",
      [TEACHER_ID],
    );
    expect(salary.rows[0]).toEqual({ monthly_salary_paisa: "0" });
  });

  it("SALARY GATE: the client whitelist refuses to even enqueue a salary revision", async () => {
    await expect(
      enqueueMutation(adminDevice.db, {
        type: MUTATION_TYPES.masterCreate,
        args: {
          table: "teacher_salary_revisions",
          id: REVISION_ID,
          data: {
            teacher_id: TEACHER_ID,
            effective_from: "2026-08-01",
            monthly_salary_paisa: "9900000",
            approved_by: ADMIN_USER,
          },
        },
        entityIds: [REVISION_ID, TEACHER_ID],
        now: () => T0 + 11_000,
      }),
    ).rejects.toSatisfy(
      (error) =>
        error instanceof AppError && error.code === "VAL_INVALID_INPUT",
    );
  });

  it("SALARY GATE: a teacher-role device pushing a salary revision is forbidden", async () => {
    const reg = await registerDevice(
      token(TEACHER_USER, "teacher"),
      { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
      "req_tch_regT",
    );
    const teacherToken = token(TEACHER_USER, "teacher", reg.deviceId);
    const response = await applyPush(
      teacherToken,
      PushRequestSchema.parse({
        deviceId: reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: [
          wireMutation(
            { db: adminDevice.db, reg, token: teacherToken },
            1,
            "master.create",
            {
              table: "teacher_salary_revisions",
              id: newId(),
              data: {
                teacher_id: TEACHER_ID,
                effective_from: "2026-08-01",
                monthly_salary_paisa: "99999999",
                approved_by: TEACHER_USER,
              },
            },
            [TEACHER_ID],
            T0 + 12_000,
          ),
        ],
      }),
      "req_tch_pushT_forbidden",
    );
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "PERM_FORBIDDEN" },
    });
    const count = await superPool.query(
      "SELECT count(*)::int AS n FROM teacher_salary_revisions WHERE institute_id = $1",
      [INSTITUTE],
    );
    expect((count.rows[0] as { n: number }).n).toBe(0);
  });

  it("an ADMIN salary-revision create applies through the whitelist, enforcing the natural key", async () => {
    // The rejected salary smuggle above parked TEACHER_ID for this device
    // (poison-chain isolation, sync §5). An operator discarding the dead
    // letter releases the parked entities — simulated directly here.
    await superPool.query(
      "DELETE FROM sync_dead_letters WHERE device_id = $1",
      [adminDevice.reg.deviceId],
    );

    const first = await applyPush(
      adminDevice.token,
      PushRequestSchema.parse({
        deviceId: adminDevice.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: [
          wireMutation(
            adminDevice,
            5,
            "master.create",
            {
              table: "teacher_salary_revisions",
              id: REVISION_ID,
              data: {
                teacher_id: TEACHER_ID,
                effective_from: "2026-08-01",
                monthly_salary_paisa: "9900000",
                reason: "Confirmed after probation",
                approved_by: ADMIN_USER,
              },
            },
            [REVISION_ID, TEACHER_ID],
            T0 + 13_000,
          ),
        ],
      }),
      "req_tch_pushA_revision",
    );
    expect(first.results[0]).toMatchObject({ status: "applied" });

    const row = await superPool.query(
      `SELECT teacher_id, effective_from::text AS effective_from,
              monthly_salary_paisa, reason, approved_by
         FROM teacher_salary_revisions WHERE id = $1`,
      [REVISION_ID],
    );
    expect(row.rows[0]).toEqual({
      teacher_id: TEACHER_ID,
      effective_from: "2026-08-01",
      monthly_salary_paisa: "9900000",
      reason: "Confirmed after probation",
      approved_by: ADMIN_USER,
    });

    // Same (teacher_id, effective_from) → domain reject, not a raw 23505.
    const duplicate = await applyPush(
      adminDevice.token,
      PushRequestSchema.parse({
        deviceId: adminDevice.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: [
          wireMutation(
            adminDevice,
            6,
            "master.create",
            {
              table: "teacher_salary_revisions",
              id: newId(),
              data: {
                teacher_id: TEACHER_ID,
                effective_from: "2026-08-01",
                monthly_salary_paisa: "1",
                approved_by: ADMIN_USER,
              },
            },
            [TEACHER_ID],
            T0 + 14_000,
          ),
        ],
      }),
      "req_tch_pushA_revision_dup",
    );
    expect(duplicate.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "TCH_SALARY_REVISION_EXISTS" },
    });
  });

  it("admin pull carries the revision as a civil date + paisa string", async () => {
    await pullAndApply(adminDevice, "req_tch_pullA2");
    expect(
      await adminDevice.db.teacher_salary_revisions.get(REVISION_ID),
    ).toMatchObject({
      teacher_id: TEACHER_ID,
      effective_from: "2026-08-01",
      monthly_salary_paisa: "9900000",
    });
  });

  it("role buckets: teacher and receptionist devices never receive teacher-satellite tables", async () => {
    for (const [userId, role] of [
      [TEACHER_USER, "teacher"],
      [RECEPTIONIST_USER, "receptionist"],
    ] as const) {
      const reg = await registerDevice(
        token(userId, role),
        { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
        `req_tch_reg_${role}`,
      );
      const response = await pullChanges(
        token(userId, role, reg.deviceId),
        PullRequestSchema.parse({
          deviceId: reg.deviceId,
          schemaVersion: SCHEMA,
          clientBuild: BUILD,
          cursor: "0",
          scopeVersion: 1,
          epoch: 1,
        }),
        `req_tch_pull_${role}`,
      );
      expect(response.changes["teacher_qualifications"]).toBeUndefined();
      expect(response.changes["teacher_performance_notes"]).toBeUndefined();
      expect(response.changes["teacher_salary_revisions"]).toBeUndefined();
      if (role === "receptionist") {
        // Receptionist buckets carry NO teacher tables at all (spec §5).
        expect(response.changes["teachers"]).toBeUndefined();
      } else {
        // This teacher user has no teacher row → own-row scope matches nothing.
        expect(response.changes["teachers"] ?? []).toEqual([]);
      }
    }
  });
});
