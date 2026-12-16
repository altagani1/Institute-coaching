import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Client-side registration (mutation type + optimistic apply) — the itest
// drives REAL device outboxes, so the feature contribution must be loaded.
import "@/features/attendance/mutations.offline";

import { MARK_SHEET_MUTATION_TYPE, type MarkSheetArgs } from "@/lib/attendance";
import { addDaysCivil, toCivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import {
  PushRequestSchema,
  toHlcString,
  toRowVersionString,
  type OutboxMutation,
  type PushResponse,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import { setSyncState, type OfflineDb } from "@/offline/db";
import { initialHlcString } from "@/offline/device";
import { enqueueMutation, pruneAcked, takePushBatch, toWireMutation } from "@/offline/outbox";
import { createTestDb, seedSession } from "@/offline/test-kit";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import type { TenantContext } from "@/server/db/tenant";
import { approveLeaveEntry } from "@/server/services/attendance/approve-leave";
import { registerDevice } from "@/server/services/sync/device";
import { applyPush } from "@/server/services/sync/push";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * `attendance.markSheet` end-to-end (extends the walking-skeleton pattern):
 * two simulated devices (REAL Dexie outboxes) mark the SAME class-day
 * through the REAL push core into Postgres with RLS live — proving the
 * S-category contract (sync-decision §6, 05 §4.4, 07 §5):
 *
 * - natural-key upsert: exactly ONE sheet row, canonical id in effects;
 * - entry UNION + per-subject HLC LWW; present override with a later HLC
 *   wins; losers archived to sync_conflicts;
 * - idempotent replay returns stored effects verbatim;
 * - backdate/future/authz violations are deterministic dead letters that
 *   advance the watermark (queue never wedges);
 * - roster drift is applied-but-flagged; teacher self-leave + admin
 *   approval seam.
 *
 * Tests are ORDER-DEPENDENT (watermarks + the shared sheet are the fixture).
 */

const INSTITUTE = "0197c400-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c400-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c400-0000-7000-8000-0000000000e2";
const RECEPTIONIST_USER = "0197c400-0000-7000-8000-0000000000e3";

const SESSION = "0197c400-0000-7000-8000-0000000000a1";
const BATCH = "0197c400-0000-7000-8000-0000000000b1";
const CLS1 = "0197c400-0000-7000-8000-0000000000c1";
const SEC1 = "0197c400-0000-7000-8000-0000000000d1";
const CLS2 = "0197c400-0000-7000-8000-0000000000c2";
const SEC2 = "0197c400-0000-7000-8000-0000000000d2";
const SUBJ = "0197c400-0000-7000-8000-0000000000f1";
const TEACHER_ROW = "0197c400-0000-7000-8000-0000000000f2";

const STU_A = "0197c400-0000-7000-8000-0000000000aa";
const STU_B = "0197c400-0000-7000-8000-0000000000ab";
const STU_C = "0197c400-0000-7000-8000-0000000000ac";
const STU_X = "0197c400-0000-7000-8000-0000000000ad";

const FIX_HLC = "0000000000000-0000-FIX";
const BUILD = "2026.07.26-1";
const SCHEMA = 2;
const KHI = "Asia/Karachi";

/** Capture base: one hour ago (past-dated HLCs are legitimate, §9). */
const T0 = Date.now() - 60 * 60 * 1000;
const DAY = toCivilDate(new Date(T0), KHI);
const ENROLLED_ON = addDaysCivil(DAY, -30);
const SESSION_START = addDaysCivil(DAY, -60);
const SESSION_END = addDaysCivil(DAY, 120);

let superPool: Pool;

interface SimDevice {
  db: OfflineDb;
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
}

let devT: SimDevice; // teacher
let devR: SimDevice; // receptionist
let devA: SimDevice; // admin

// Shared across ordered tests.
let sheetId = ""; // devT's client-minted id — becomes canonical
let entryA = ""; // canonical entry id for STU_A (minted by devT)
let entryB = ""; // canonical entry id for STU_B (minted by devT)
let leaveEntryId = ""; // teacher self-leave entry
let devRFirstWire: OutboxMutation[] = [];
let devRFirstEffectsSheetId = "";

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
    sessionId: "sess-att",
    jti: "jti-att",
  };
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

/** Wire-constructed mutation (a device we drive by hand, ids explicit). */
function wireMutation(
  device: SimDevice,
  mutationId: number,
  args: MarkSheetArgs,
  captureMs: number,
): OutboxMutation {
  return {
    mutationId,
    type: MARK_SHEET_MUTATION_TYPE,
    opSchema: 1,
    hlc: toHlcString({
      physical: captureMs,
      logical: 0,
      deviceId: device.reg.deviceCode,
    }),
    args,
    entityIds: [args.sheetId, ...args.entries.map((entry) => entry.entryId)],
    enqueuedAt: new Date(captureMs).toISOString(),
  };
}

async function pushWire(
  device: SimDevice,
  mutations: OutboxMutation[],
  requestId: string,
): Promise<PushResponse> {
  return applyPush(
    device.token,
    PushRequestSchema.parse({
      deviceId: device.reg.deviceId,
      schemaVersion: SCHEMA,
      clientBuild: BUILD,
      mutations,
    }),
    requestId,
  );
}

/** `effects` of an applied/skipped result (typed access over the union). */
function effectsOf(
  result: PushResponse["results"][number] | undefined,
): Record<string, unknown> {
  if (result === undefined) return {};
  return "effects" in result ? (result.effects ?? {}) : {};
}

function studentArgs(overrides: Partial<MarkSheetArgs>): MarkSheetArgs {
  return {
    sheetType: "student",
    sheetId: newId(),
    classId: CLS1,
    sectionId: SEC1,
    batchId: BATCH,
    date: DAY,
    entries: [],
    ...overrides,
  };
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA ??= "2";

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Attendance Institute', 'attendance-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone, attendance_backdate_limit_days,
                                     created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 3, $4, $4, 1, 1, $5)`,
    [newId(), INSTITUTE, KHI, now, FIX_HLC],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@att.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@att.itest", "Teacher"],
    [RECEPTIONIST_USER, "receptionist", "reception@att.itest", "Reception"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }

  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date, is_current,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', $3, $4, true, $5, $5, 1, 2, $6)`,
    [SESSION, INSTITUTE, SESSION_START, SESSION_END, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active', $4, $4, 1, 3, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );
  for (const [id, name, level] of [
    [CLS1, "9th", 9],
    [CLS2, "10th", 10],
  ] as const) {
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order,
                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $5, 1, 4, $6)`,
      [id, INSTITUTE, name, level, now, FIX_HLC],
    );
  }
  for (const [id, classId, name] of [
    [SEC1, CLS1, "A"],
    [SEC2, CLS2, "A"],
  ] as const) {
    await superPool.query(
      `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, 40, $5, $5, 1, 5, $6)`,
      [id, INSTITUTE, classId, name, now, FIX_HLC],
    );
  }
  await superPool.query(
    `INSERT INTO subjects (id, institute_id, name, code,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Physics', 'PHY', $3, $3, 1, 6, $4)`,
    [SUBJ, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO teachers (id, institute_id, user_id, full_name, gender, joining_date,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'Sir Kamran', 'male', $4, $5, $5, 1, 7, $6)`,
    [TEACHER_ROW, INSTITUTE, TEACHER_USER, ENROLLED_ON, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO teacher_assignments (id, institute_id, teacher_id, subject_id,
                                      class_id, section_id, batch_id,
                                      created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 1, 8, $9)`,
    [newId(), INSTITUTE, TEACHER_ROW, SUBJ, CLS1, SEC1, BATCH, now, FIX_HLC],
  );

  let rv = 10;
  for (const [id, name] of [
    [STU_A, "Ayesha Khan"],
    [STU_B, "Bilal Ahmed"],
    [STU_C, "Danish Raza"],
    [STU_X, "Xavier Ghost"],
  ] as const) {
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'female', $4, $4, 1, $5, $6)`,
      [id, INSTITUTE, name, now, rv++, FIX_HLC],
    );
  }
  // STU_A/B/C enrolled in group 1; STU_X in group 2 (roster drift case).
  for (const [studentId, classId, secId, roll] of [
    [STU_A, CLS1, SEC1, "1"],
    [STU_B, CLS1, SEC1, "2"],
    [STU_C, CLS1, SEC1, "3"],
    [STU_X, CLS2, SEC2, "1"],
  ] as const) {
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id, batch_id,
                                roll_no, status, enrolled_on,
                                created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9, $9, 1, $10, $11)`,
      [newId(), INSTITUTE, studentId, classId, secId, BATCH, roll, ENROLLED_ON, now, rv++, FIX_HLC],
    );
  }

  devT = await simDevice(TEACHER_USER, "teacher", "req_att_regT");
  devR = await simDevice(RECEPTIONIST_USER, "receptionist", "req_att_regR");
  devA = await simDevice(ADMIN_USER, "admin", "req_att_regA");
}, 120_000);

afterAll(async () => {
  devT?.db.close();
  devR?.db.close();
  devA?.db.close();
  await superPool.end();
});

describe("attendance.markSheet across two devices (S-category)", () => {
  it("teacher device marks first: sheet inserted with server-derived roster_count and audit", async () => {
    entryA = newId();
    entryB = newId();
    const args = studentArgs({
      entries: [
        { entryId: entryA, studentId: STU_A, status: "absent" },
        { entryId: entryB, studentId: STU_B, status: "absent", remarks: "Family emergency" },
      ],
    });
    sheetId = args.sheetId;

    await enqueueMutation(devT.db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args,
      entityIds: [sheetId, entryA, entryB],
      now: () => T0 + 1_000,
    });
    const { response } = await pushOutbox(devT, "req_att_pushT1");

    const first = response.results[0];
    expect(first).toMatchObject({ status: "applied" });
    const firstEffects = effectsOf(first);
    expect(firstEffects["sheetId"]).toBe(sheetId);
    expect(firstEffects["entryIds"]).toEqual({ [entryA]: entryA, [entryB]: entryB });

    const sheet = await superPool.query(
      `SELECT sheet_type, class_id, roster_count, marked_by, attendance_date::text AS d
         FROM attendance_sheets WHERE id = $1`,
      [sheetId],
    );
    expect(sheet.rows[0]).toMatchObject({
      sheet_type: "student",
      class_id: CLS1,
      roster_count: 3, // server-derived from enrollments active on DAY
      marked_by: TEACHER_USER,
      d: DAY,
    });
    const audits = await superPool.query(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE institute_id = $1 AND action = 'attendance.sheet.marked' AND source = 'sync'`,
      [INSTITUTE],
    );
    expect((audits.rows[0] as { n: number }).n).toBe(1);
  });

  it("receptionist device marks the SAME class-day: ONE sheet, union of entries, HLC LWW on overlap, loser archived", async () => {
    const rSheetId = newId();
    const rEntryA = newId();
    const rEntryC = newId();
    const args = studentArgs({
      sheetId: rSheetId,
      entries: [
        { entryId: rEntryA, studentId: STU_A, status: "leave" }, // overlap, later capture
        { entryId: rEntryC, studentId: STU_C, status: "late", remarks: "Arrived 09:20" },
      ],
    });
    await enqueueMutation(devR.db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args,
      entityIds: [rSheetId, rEntryA, rEntryC],
      now: () => T0 + 9_000, // 09:30 vs the teacher's 09:00 (05 §4.4)
    });
    const { response, wire } = await pushOutbox(devR, "req_att_pushR1");
    devRFirstWire = wire;

    const result = response.results[0];
    expect(result).toMatchObject({ status: "applied" });
    const effects = effectsOf(result);
    devRFirstEffectsSheetId = effects["sheetId"] as string;
    expect(devRFirstEffectsSheetId).toBe(sheetId); // canonical id — NOT rSheetId
    expect(effects["entryIds"]).toMatchObject({
      [rEntryA]: entryA, // existing row kept its identity
      [rEntryC]: rEntryC,
    });
    expect((result as { conflicts?: unknown[] }).conflicts).toHaveLength(1);

    // Exactly ONE sheet for the natural key — the uq constraint holds.
    const sheets = await superPool.query(
      `SELECT count(*)::int AS n FROM attendance_sheets
        WHERE institute_id = $1 AND class_id = $2 AND section_id = $3
          AND batch_id = $4 AND attendance_date = $5`,
      [INSTITUTE, CLS1, SEC1, BATCH, DAY],
    );
    expect((sheets.rows[0] as { n: number }).n).toBe(1);

    const entries = await superPool.query(
      `SELECT student_id, status, remarks FROM attendance_entries
        WHERE sheet_id = $1 ORDER BY student_id`,
      [sheetId],
    );
    expect(entries.rows).toEqual([
      { student_id: STU_A, status: "leave", remarks: null }, // 09:30 won
      { student_id: STU_B, status: "absent", remarks: "Family emergency" },
      { student_id: STU_C, status: "late", remarks: "Arrived 09:20" },
    ]);

    // The 09:00 'absent' loser is archived (05 §4.4).
    const conflicts = await superPool.query(
      `SELECT table_name, field, losing_value->>'status' AS losing_status
         FROM sync_conflicts
        WHERE institute_id = $1 AND entity_id = $2`,
      [INSTITUTE, entryA],
    );
    expect(conflicts.rows[0]).toEqual({
      table_name: "attendance_entries",
      field: "status",
      losing_status: "absent",
    });
  });

  it("explicit present override with a LATER HLC wins; a stale re-mark afterwards loses", async () => {
    // Teacher corrects STU_A back to present at T0+20s.
    const args = studentArgs({
      sheetId,
      entries: [{ entryId: entryA, studentId: STU_A, status: "present" }],
    });
    await enqueueMutation(devT.db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args,
      entityIds: [sheetId, entryA],
      now: () => T0 + 20_000,
    });
    const { response } = await pushOutbox(devT, "req_att_pushT2");
    expect(response.results[0]).toMatchObject({ status: "applied" });

    const afterOverride = await superPool.query(
      "SELECT status FROM attendance_entries WHERE id = $1",
      [entryA],
    );
    expect(afterOverride.rows[0]).toEqual({ status: "present" });

    // A stale device pushes the old 'absent' (captured T0+15s < T0+20s).
    const stale = wireMutation(
      devR,
      2,
      studentArgs({
        sheetId,
        entries: [{ entryId: newId(), studentId: STU_A, status: "absent" }],
      }),
      T0 + 15_000,
    );
    const staleResponse = await pushWire(devR, [stale], "req_att_stale");
    expect(staleResponse.results[0]).toMatchObject({
      status: "applied", // stale entries drop silently; the save still applies
      conflicts: [
        expect.objectContaining({ table: "attendance_entries", entityId: entryA }),
      ],
    });
    const afterStale = await superPool.query(
      "SELECT status, version FROM attendance_entries WHERE id = $1",
      [entryA],
    );
    expect(afterStale.rows[0]).toMatchObject({ status: "present" });

    // Still exactly one entry row for (sheet, STU_A).
    const count = await superPool.query(
      `SELECT count(*)::int AS n FROM attendance_entries
        WHERE sheet_id = $1 AND student_id = $2`,
      [sheetId, STU_A],
    );
    expect((count.rows[0] as { n: number }).n).toBe(1);
  });

  it("duplicate re-push of the receptionist batch is idempotent — stored effects verbatim, same canonical sheetId", async () => {
    const response = await pushWire(devR, devRFirstWire, "req_att_replay");
    expect(response.results[0]).toMatchObject({ status: "skipped" });
    expect(effectsOf(response.results[0])["sheetId"]).toBe(devRFirstEffectsSheetId);
    const entries = await superPool.query(
      "SELECT count(*)::int AS n FROM attendance_entries WHERE sheet_id = $1",
      [sheetId],
    );
    expect((entries.rows[0] as { n: number }).n).toBe(3);
  });

  it("marks-vs-roster drift: an entry for a student outside the group APPLIES but is flagged for review", async () => {
    const driftEntry = newId();
    const drift = wireMutation(
      devR,
      3,
      studentArgs({
        sheetId,
        entries: [{ entryId: driftEntry, studentId: STU_X, status: "absent" }],
      }),
      T0 + 30_000,
    );
    const response = await pushWire(devR, [drift], "req_att_drift");
    expect(response.results[0]).toMatchObject({ status: "applied" });

    const entry = await superPool.query(
      "SELECT status FROM attendance_entries WHERE id = $1",
      [driftEntry],
    );
    expect(entry.rows[0]).toEqual({ status: "absent" }); // testimony, applied
    const flags = await superPool.query(
      `SELECT count(*)::int AS n FROM sync_conflicts
        WHERE institute_id = $1 AND entity_id = $2 AND field = 'roster_drift'`,
      [INSTITUTE, driftEntry],
    );
    expect((flags.rows[0] as { n: number }).n).toBe(1);
  });

  it("future dates dead-letter with ATT_FUTURE_DATE and the watermark still advances", async () => {
    const future = wireMutation(
      devR,
      4,
      studentArgs({ date: addDaysCivil(DAY, 1) }),
      T0 + 31_000,
    );
    const follow = wireMutation(
      devR,
      5,
      studentArgs({
        sheetId,
        entries: [{ entryId: newId(), studentId: STU_B, status: "late" }],
      }),
      T0 + 32_000,
    );
    const response = await pushWire(devR, [future, follow], "req_att_future");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "ATT_FUTURE_DATE" },
    });
    expect(response.results[1]).toMatchObject({ status: "applied" }); // queue not wedged
    expect(response.lastMutationId).toBe(5);

    const dead = await superPool.query(
      `SELECT error_code FROM sync_dead_letters WHERE device_id = $1`,
      [devR.reg.deviceId],
    );
    expect(dead.rows).toEqual([{ error_code: "ATT_FUTURE_DATE" }]);
  });

  it("backdating beyond the limit dead-letters for non-admins (HLC capture time, not apply time)", async () => {
    const tooOld = wireMutation(
      devT,
      3,
      studentArgs({ date: addDaysCivil(DAY, -4) }),
      T0 + 33_000,
    );
    const response = await pushWire(devT, [tooOld], "req_att_backdate");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "ATT_BACKDATE_LIMIT" },
    });

    // Admin may backdate to the session start: DAY-10 applies fine.
    const backdated = studentArgs({ date: addDaysCivil(DAY, -10) });
    await enqueueMutation(devA.db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args: backdated,
      entityIds: [backdated.sheetId],
      now: () => T0 + 34_000,
    });
    const adminPush = await pushOutbox(devA, "req_att_admin_backdate");
    expect(adminPush.response.results[0]).toMatchObject({ status: "applied" });
    const sheet = await superPool.query(
      "SELECT roster_count FROM attendance_sheets WHERE id = $1",
      [backdated.sheetId],
    );
    expect(sheet.rows[0]).toEqual({ roster_count: 3 });
  });

  it("a teacher marking OUTSIDE their assigned groups dead-letters with ATT_NOT_ASSIGNED", async () => {
    const foreign = wireMutation(
      devT,
      4,
      studentArgs({ classId: CLS2, sectionId: SEC2 }),
      T0 + 35_000,
    );
    const response = await pushWire(devT, [foreign], "req_att_notassigned");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "ATT_NOT_ASSIGNED" },
    });
  });

  it("a receptionist cannot mark the TEACHER sheet (matrix row 6: students only)", async () => {
    const teacherSheet = wireMutation(
      devR,
      6,
      {
        sheetType: "teacher",
        sheetId: newId(),
        date: DAY,
        entries: [{ entryId: newId(), teacherId: TEACHER_ROW, status: "absent" }],
      },
      T0 + 36_000,
    );
    const response = await pushWire(devR, [teacherSheet], "req_att_recep_teacher");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "PERM_FORBIDDEN" },
    });
  });

  it("teacher self-leave lands with approval_status='pending'; admin resolves it via the approve service", async () => {
    leaveEntryId = newId();
    const selfLeave: MarkSheetArgs = {
      sheetType: "teacher",
      sheetId: newId(),
      date: DAY,
      entries: [
        {
          entryId: leaveEntryId,
          teacherId: TEACHER_ROW,
          status: "leave",
          approvalStatus: "pending",
        },
      ],
    };
    // Wire-constructed (devT's Dexie counter is behind its wire watermark).
    const response = await pushWire(
      devT,
      [wireMutation(devT, 5, selfLeave, T0 + 37_000)],
      "req_att_selfleave",
    );
    expect(response.results[0]).toMatchObject({ status: "applied" });

    const pending = await superPool.query(
      "SELECT approval_status, row_version FROM attendance_entries WHERE id = $1",
      [leaveEntryId],
    );
    expect(pending.rows[0]).toMatchObject({ approval_status: "pending" });
    const beforeRowVersion = BigInt(
      (pending.rows[0] as { row_version: string }).row_version,
    );

    // A teacher may NOT approve — attendance:approve is admin-only.
    const teacherCtx: TenantContext = {
      instituteId: INSTITUTE,
      userId: TEACHER_USER,
      role: "teacher",
      requestId: "req_att_approve_denied",
    };
    await expect(
      approveLeaveEntry(teacherCtx, { entryId: leaveEntryId, decision: "approved" }),
    ).rejects.toMatchObject({ code: "PERM_FORBIDDEN" });

    const adminCtx: TenantContext = {
      instituteId: INSTITUTE,
      userId: ADMIN_USER,
      role: "admin",
      requestId: "req_att_approve",
    };
    const approved = await approveLeaveEntry(adminCtx, {
      entryId: leaveEntryId,
      decision: "approved",
    });
    expect(approved).toEqual({ entryId: leaveEntryId, approvalStatus: "approved" });

    const resolved = await superPool.query(
      "SELECT approval_status, row_version, version FROM attendance_entries WHERE id = $1",
      [leaveEntryId],
    );
    expect(resolved.rows[0]).toMatchObject({ approval_status: "approved", version: 2 });
    // The approval consumed a fresh row_version — it ships through pull.
    expect(
      BigInt((resolved.rows[0] as { row_version: string }).row_version),
    ).toBeGreaterThan(beforeRowVersion);

    // Second resolution is a deterministic conflict.
    await expect(
      approveLeaveEntry(adminCtx, { entryId: leaveEntryId, decision: "rejected" }),
    ).rejects.toMatchObject({ code: "ATT_LEAVE_ALREADY_RESOLVED" });

    const audits = await superPool.query(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE institute_id = $1 AND action = 'attendance.leave.approved' AND source = 'online'`,
      [INSTITUTE],
    );
    expect((audits.rows[0] as { n: number }).n).toBe(1);
  });
});
