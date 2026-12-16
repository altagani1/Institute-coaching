import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "@/lib/ids";
import {
  MUTATION_TYPES,
  PushRequestSchema,
  toRowVersionString,
  type OutboxMutation,
  type PushResponse,
  type RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import { setSyncState, type OfflineDb } from "@/offline/db";
import { initialHlcString } from "@/offline/device";
import {
  enqueueMutation,
  pruneAcked,
  takePushBatch,
  toWireMutation,
} from "@/offline/outbox";
import { createTestDb, seedSession } from "@/offline/test-kit";
// Client-side registrations (students.admit mutation, master whitelist) —
// exactly what SyncProvider's bootstrap import guarantees in the app.
import "@/features/students/mutations.offline";
import {
  admitEntityIds,
  AdmitStudentArgsSchema,
  STUDENTS_ADMIT,
  type AdmitStudentArgs,
} from "@/features/students/schemas";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { blindIndex, decryptPii } from "@/server/crypto/pii";
import { registerDevice } from "@/server/services/sync/device";
import { applyPush } from "@/server/services/sync/push";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * `students.admit` end-to-end (extends the walking-skeleton pattern): a REAL
 * receptionist device outbox pushes the admission aggregate through the REAL
 * push core into Postgres with RLS live — proving 07 §3.2/§3.5:
 *
 * - ONE atomic aggregate: student + guardians + student_phones + enrollment
 *   + student_subjects + admission-remark note;
 * - `admission_no`/`roll_no` allocated at apply and returned as EFFECTS
 *   (roll book created on demand, ADR-3 kind format);
 * - PII encrypted at rest (envelopes + blind indexes; audits masked);
 * - duplicate-CNIC re-check → deterministic `STU_DUPLICATE_CNIC` dead letter
 *   carrying the whole aggregate;
 * - capacity re-check → `CLS_CAPACITY_EXCEEDED`;
 * - authz re-check → teachers cannot admit;
 * - idempotent replay returns the SAME numbers;
 * - the PII `sensitive` seam on `master.update` (b_form_cnic → bFormEnc +
 *   cnicHash) including its duplicate guard.
 *
 * Tests are ORDER-DEPENDENT (device watermarks + admitted rows are the
 * running fixture).
 */

const INSTITUTE = "0197c300-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c300-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c300-0000-7000-8000-0000000000e2";
const RECEPTIONIST_USER = "0197c300-0000-7000-8000-0000000000e3";

const SESSION = "0197c300-0000-7000-8000-0000000000a1";
const BATCH = "0197c300-0000-7000-8000-0000000000b1";
const CLOSED_BATCH = "0197c300-0000-7000-8000-0000000000b2";
const CLS = "0197c300-0000-7000-8000-0000000000c1";
const SEC = "0197c300-0000-7000-8000-0000000000d1"; // capacity 2
const SUBJ_PHY = "0197c300-0000-7000-8000-0000000000f1";
const SUBJ_MTH = "0197c300-0000-7000-8000-0000000000f2";

const FIX_HLC = "0000000000000-0000-FIX";
const BUILD = "2026.07.26-1";
const SCHEMA = 2;

const CNIC_ONE = "3520211111111";

let superPool: Pool;

interface SimDevice {
  db: OfflineDb;
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
}

let devR: SimDevice; // receptionist — the admission persona
let devT: SimDevice; // teacher — authz reject case

// Shared ordered-test state.
let firstArgs: AdmitStudentArgs;
let firstWire: OutboxMutation[] = [];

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
    sessionId: "sess-stu",
    jti: "jti-stu",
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

function effectsOf(
  result: PushResponse["results"][number] | undefined,
): Record<string, unknown> {
  if (result === undefined) return {};
  return "effects" in result ? (result.effects ?? {}) : {};
}

/** A fully-populated admission aggregate (wire shape, ids minted). */
function admitArgs(overrides?: {
  cnic?: string | undefined;
  batchId?: string;
  note?: string;
}): AdmitStudentArgs {
  return AdmitStudentArgsSchema.parse({
    student: {
      id: newId(),
      full_name: "Ayesha Siddiqui",
      father_name: "Rashid Siddiqui",
      gender: "female",
      date_of_birth: "2014-05-20",
      ...(overrides?.cnic === undefined ? {} : { b_form_cnic: overrides.cnic }),
      address: "House 5, Street 9, Model Town",
      city: "Lahore",
      admission_date: "2026-07-26",
    },
    guardians: [
      {
        id: newId(),
        full_name: "Rashid Siddiqui",
        relationship: "father",
        cnic: "3520233333333",
        occupation: "Teacher",
        is_primary: true,
        is_emergency_contact: true,
        phones: [
          {
            id: newId(),
            phone: "03001234567",
            label: "Father",
            is_primary: true,
            sms_enabled: true,
          },
        ],
      },
    ],
    enrollment: {
      id: newId(),
      class_id: CLS,
      section_id: SEC,
      batch_id: overrides?.batchId ?? BATCH,
      enrolled_on: "2026-07-26",
    },
    subjects: [
      { id: newId(), subject_id: SUBJ_PHY },
      { id: newId(), subject_id: SUBJ_MTH },
    ],
    ...(overrides?.note === undefined ? {} : { note: overrides.note }),
  });
}

async function enqueueAdmit(
  device: SimDevice,
  args: AdmitStudentArgs,
): Promise<void> {
  await enqueueMutation(device.db, {
    type: STUDENTS_ADMIT,
    args,
    entityIds: admitEntityIds(args),
  });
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
     VALUES ($1, 'Students Institute', 'students-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@stu.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@stu.itest", "Teacher"],
    [RECEPTIONIST_USER, "receptionist", "reception@stu.itest", "Reception"],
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
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', true, $3, $3, 1, 2, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  for (const [id, name, status, rv] of [
    [BATCH, "2026-27", "active", 3],
    [CLOSED_BATCH, "2025-26", "closed", 4],
  ] as const) {
    await superPool.query(
      `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5::batch_status, $6, $6, 1, $7, $8)`,
      [id, INSTITUTE, SESSION, name, status, now, rv, FIX_HLC],
    );
  }
  await superPool.query(
    `INSERT INTO classes (id, institute_id, name, level_order,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '5th', 5, $3, $3, 1, 5, $4)`,
    [CLS, INSTITUTE, now, FIX_HLC],
  );
  // Tiny capacity so the third admission overflows deterministically.
  await superPool.query(
    `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'A', 2, $4, $4, 1, 6, $5)`,
    [SEC, INSTITUTE, CLS, now, FIX_HLC],
  );
  for (const [id, name, code, rv] of [
    [SUBJ_PHY, "Physics", "PHY", 7],
    [SUBJ_MTH, "Mathematics", "MTH", 8],
  ] as const) {
    await superPool.query(
      `INSERT INTO subjects (id, institute_id, name, code,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $5, 1, $6, $7)`,
      [id, INSTITUTE, name, code, now, rv, FIX_HLC],
    );
  }
  // The institute-lifetime admission book (provisioning default: ADM-, pad 6).
  // NOTE: no roll:* sequence — the handler must create it on demand.
  await superPool.query(
    `INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
     VALUES ($1, 'admission', 'ADM-', 1, 6)`,
    [INSTITUTE],
  );
});

afterAll(async () => {
  devR?.db.close();
  devT?.db.close();
  await superPool.end();
});

describe("students.admit end-to-end", () => {
  it("registers the receptionist and teacher devices", async () => {
    devR = await simDevice(RECEPTIONIST_USER, "receptionist", "req_stu_regR");
    devT = await simDevice(TEACHER_USER, "teacher", "req_stu_regT");
    expect(devR.reg.deviceCode).not.toBe(devT.reg.deviceCode);
  });

  it("applies the aggregate atomically and allocates admission_no + roll_no as effects", async () => {
    firstArgs = admitArgs({ cnic: CNIC_ONE, note: "Admitted mid-term." });
    await enqueueAdmit(devR, firstArgs);
    const { response, wire } = await pushOutbox(devR, "req_stu_push1");
    firstWire = wire;

    expect(response.results[0]?.status).toBe("applied");
    const effects = effectsOf(response.results[0]);
    expect(effects["admissionNo"]).toBe("ADM-000001");
    expect(effects["rollNo"]).toBe("01");
    // student + enrollment + 1 guardian + 1 phone + 2 subjects = 6 rows
    expect(effects["rowVersions"]).toHaveLength(6);

    const student = await superPool.query(
      `SELECT admission_no, full_name, status, b_form_enc, cnic_hash, city
         FROM students WHERE id = $1`,
      [firstArgs.student.id],
    );
    expect(student.rows[0]).toMatchObject({
      admission_no: "ADM-000001",
      full_name: "Ayesha Siddiqui",
      status: "active",
      cnic_hash: blindIndex(CNIC_ONE),
    });

    const enrollment = await superPool.query(
      `SELECT roll_no, status, class_id, section_id, batch_id
         FROM enrollments WHERE id = $1`,
      [firstArgs.enrollment.id],
    );
    expect(enrollment.rows[0]).toMatchObject({
      roll_no: "01",
      status: "active",
      class_id: CLS,
      section_id: SEC,
      batch_id: BATCH,
    });

    const counts = await superPool.query(
      `SELECT
         (SELECT count(*)::int FROM guardians WHERE student_id = $1) AS guardians,
         (SELECT count(*)::int FROM student_phones WHERE student_id = $1) AS phones,
         (SELECT count(*)::int FROM student_subjects WHERE enrollment_id = $2) AS subjects,
         (SELECT count(*)::int FROM student_notes WHERE student_id = $1) AS notes`,
      [firstArgs.student.id, firstArgs.enrollment.id],
    );
    expect(counts.rows[0]).toEqual({ guardians: 1, phones: 1, subjects: 2, notes: 1 });

    // The roll book was created ON DEMAND with the ADR-3 kind format.
    const rollSeq = await superPool.query(
      `SELECT next_value FROM number_sequences WHERE institute_id = $1 AND kind = $2`,
      [INSTITUTE, `roll:${CLS}:${SEC}:${BATCH}`],
    );
    expect(rollSeq.rows[0]).toEqual({ next_value: "2" });
  });

  it("encrypts PII at rest and keeps it out of the audit payload", async () => {
    const student = await superPool.query(
      `SELECT b_form_enc FROM students WHERE id = $1`,
      [firstArgs.student.id],
    );
    const envelope = (student.rows[0] as { b_form_enc: string }).b_form_enc;
    expect(envelope.startsWith("v1.")).toBe(true);
    expect(envelope).not.toContain(CNIC_ONE);
    expect(decryptPii(envelope)).toBe(CNIC_ONE);

    const phone = await superPool.query(
      `SELECT phone_enc, phone_hash, phone_last4 FROM student_phones WHERE student_id = $1`,
      [firstArgs.student.id],
    );
    const phoneRow = phone.rows[0] as {
      phone_enc: string;
      phone_hash: string;
      phone_last4: string;
    };
    expect(decryptPii(phoneRow.phone_enc)).toBe("+923001234567");
    expect(phoneRow.phone_hash).toBe(blindIndex("+923001234567"));
    expect(phoneRow.phone_last4).toBe("4567");

    const audit = await superPool.query(
      `SELECT action, after FROM audit_logs
        WHERE institute_id = $1 AND entity_id = $2 AND source = 'sync'`,
      [INSTITUTE, firstArgs.student.id],
    );
    expect(audit.rows[0]).toMatchObject({ action: "students.student.admitted" });
    const auditJson = JSON.stringify(audit.rows[0]);
    expect(auditJson).not.toContain(CNIC_ONE);
    expect(auditJson).not.toContain("3001234567");
  });

  it("idempotent replay returns the SAME admission and roll numbers", async () => {
    const response = await applyPush(
      devR.token,
      PushRequestSchema.parse({
        deviceId: devR.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        mutations: firstWire,
      }),
      "req_stu_replay",
    );
    expect(response.results[0]).toMatchObject({
      status: "skipped",
      effects: expect.objectContaining({
        admissionNo: "ADM-000001",
        rollNo: "01",
      }) as unknown,
    });
    const count = await superPool.query(
      `SELECT count(*)::int AS n FROM students WHERE id = $1`,
      [firstArgs.student.id],
    );
    expect((count.rows[0] as { n: number }).n).toBe(1);
  });

  it("rejects a duplicate CNIC deterministically (dead letter carries the aggregate)", async () => {
    const dup = admitArgs({ cnic: CNIC_ONE });
    await enqueueAdmit(devR, dup);
    const { response } = await pushOutbox(devR, "req_stu_dup");

    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "STU_DUPLICATE_CNIC" },
    });
    // Watermark advanced (queue never wedges) and NOTHING partial landed.
    const rows = await superPool.query(
      `SELECT count(*)::int AS n FROM students WHERE id = $1`,
      [dup.student.id],
    );
    expect((rows.rows[0] as { n: number }).n).toBe(0);
    const dead = await superPool.query(
      `SELECT error_code, parked_entity_ids FROM sync_dead_letters
        WHERE device_id = $1 AND error_code = 'STU_DUPLICATE_CNIC'`,
      [devR.reg.deviceId],
    );
    expect(dead.rowCount).toBe(1);
    expect(
      (dead.rows[0] as { parked_entity_ids: string[] }).parked_entity_ids,
    ).toEqual(admitEntityIds(dup));
    // The advanced watermark prunes the rejected entry from the outbox.
    expect(await devR.db.outbox.count()).toBe(0);
  });

  it("rejects when the section is full (capacity re-check at apply)", async () => {
    // Seat 2 of 2.
    const second = admitArgs({ cnic: "3520222222222" });
    await enqueueAdmit(devR, second);
    const ok = await pushOutbox(devR, "req_stu_cap1");
    expect(ok.response.results[0]?.status).toBe("applied");
    expect(effectsOf(ok.response.results[0])["rollNo"]).toBe("02");

    // Seat 3 overflows.
    const third = admitArgs({ cnic: "3520244444444" });
    await enqueueAdmit(devR, third);
    const { response } = await pushOutbox(devR, "req_stu_cap2");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "CLS_CAPACITY_EXCEEDED" },
    });
  });

  it("rejects enrollment into a closed batch", async () => {
    const closed = admitArgs({ cnic: "3520255555555", batchId: CLOSED_BATCH });
    await enqueueAdmit(devR, closed);
    const { response } = await pushOutbox(devR, "req_stu_closed");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "STU_BATCH_CLOSED" },
    });
  });

  it("re-verifies authz at apply: a teacher cannot admit", async () => {
    const args = admitArgs({ cnic: "3520266666666" });
    await enqueueAdmit(devT, args);
    const { response } = await pushOutbox(devT, "req_stu_teacher");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "PERM_FORBIDDEN" },
    });
  });

  it("master.update re-encrypts a changed CNIC through the sensitive seam", async () => {
    const newCnic = "3520277777777";
    await enqueueMutation(devR.db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "students",
        id: firstArgs.student.id,
        baseVersion: 1,
        changedFields: { b_form_cnic: newCnic, city: "Kasur" },
      },
      entityIds: [firstArgs.student.id],
    });
    const { response } = await pushOutbox(devR, "req_stu_pii_update");
    expect(response.results[0]?.status).toBe("applied");

    const row = await superPool.query(
      `SELECT b_form_enc, cnic_hash, city, version, field_hlc FROM students WHERE id = $1`,
      [firstArgs.student.id],
    );
    const updated = row.rows[0] as {
      b_form_enc: string;
      cnic_hash: string;
      city: string;
      version: number;
      field_hlc: Record<string, string>;
    };
    expect(decryptPii(updated.b_form_enc)).toBe(newCnic);
    expect(updated.cnic_hash).toBe(blindIndex(newCnic));
    expect(updated.city).toBe("Kasur");
    expect(updated.version).toBe(2);
    // FHLC tracks the LOGICAL wire field, not the derived columns.
    expect(Object.keys(updated.field_hlc)).toContain("b_form_cnic");

    // The conflict/audit surfaces never see the plaintext.
    const audit = await superPool.query(
      `SELECT after FROM audit_logs
        WHERE institute_id = $1 AND entity_id = $2 AND action = 'students.student.updated'`,
      [INSTITUTE, firstArgs.student.id],
    );
    expect(JSON.stringify(audit.rows)).not.toContain(newCnic);
  });

  it("master.update duplicate guard rejects stealing another student's CNIC", async () => {
    await enqueueMutation(devR.db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "students",
        id: firstArgs.student.id,
        baseVersion: 2,
        changedFields: { b_form_cnic: "3520222222222" }, // the 2nd student's
      },
      entityIds: [firstArgs.student.id],
    });
    const { response } = await pushOutbox(devR, "req_stu_pii_dup");
    expect(response.results[0]).toMatchObject({
      status: "rejected",
      error: { code: "STU_DUPLICATE_CNIC" },
    });
  });
});
