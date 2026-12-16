import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Client-side registrations for ALL composed modules — exactly what
// SyncProvider's bootstrap import guarantees in the app.
import "@/features/students/mutations.offline";
import "@/features/attendance/mutations.offline";
import "@/features/fees/mutations.offline";
import "@/features/marks/mutations.offline";

import {
  FEES_RECORD_PAYMENT,
  RecordPaymentArgsSchema,
  recordPaymentEntityIds,
  type RecordPaymentArgs,
} from "@/features/fees/schemas/payments";
import {
  admitEntityIds,
  AdmitStudentArgsSchema,
  STUDENTS_ADMIT,
  type AdmitStudentArgs,
} from "@/features/students/schemas";
import { MARK_SHEET_MUTATION_TYPE, type MarkSheetArgs } from "@/lib/attendance";
import {
  addDaysCivil,
  asCivilDate,
  todayInZone,
  type CivilDate,
} from "@/lib/dates";
import { newId } from "@/lib/ids";
import { ENTER_MARKS_MUTATION_TYPE, type EnterMarksArgs } from "@/lib/marks";
import {
  formatProvisionalNo,
  PullRequestSchema,
  PushRequestSchema,
  toRowVersionString,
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
import type { TenantContext } from "@/server/db/tenant";
import { runFeeRemindersForInstitute } from "@/server/jobs/fee-reminders";
import { createAnnouncement } from "@/server/services/announcements/service";
import { generateMonthlyDuesForInstitute } from "@/server/services/fees/billing";
import { createFeeStructure } from "@/server/services/fees/billing-structures";
import { resolveHeldPayment } from "@/server/services/fees/payments";
import { publishResults } from "@/server/services/marks/publish";
import { loadReportCardData } from "@/server/services/marks/report-card";
import { drainOutbox } from "@/server/services/notifications/dispatcher";
import {
  createPaper,
  finalizePaper,
  setPaperQuestions,
} from "@/server/services/question-bank/papers";
import { loadPaperPrintData } from "@/server/services/question-bank/print";
import { createQuestion } from "@/server/services/question-bank/questions";
import { createTopic } from "@/server/services/question-bank/topics";
import { registerDevice } from "@/server/services/sync/device";
import { pullChanges } from "@/server/services/sync/pull";
import { applyPush } from "@/server/services/sync/push";
import {
  createTestSession,
  upsertTest,
} from "@/server/services/test-sessions/service";
import { renderPdfToBuffer } from "@/server/pdf/render";
import { PaperDocument } from "@/server/pdf/templates/paper";
import { ReportCardDocument } from "@/server/pdf/templates/report-card";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * STAGE-D COMPOSITION (walking-skeleton extension): the Stage-D handlers
 * compose across modules and devices —
 *
 * 1. a RECEPTIONIST device captures an ADMISSION (`students.admit`) and
 *    today's attendance sheet marking that brand-new student ABSENT
 *    (`attendance.markSheet`) OFFLINE, in one outbox;
 * 2. ONE push applies both in order — the sheet entry references the student
 *    row created earlier in the SAME batch;
 * 3. a TEACHER device pulls from 0 and sees the student, the enrollment and
 *    the sheet — because its `teacher_assignments` triple matches — while a
 *    student in an UNASSIGNED group stays outside its buckets.
 *
 * STAGE-E EXTENSION (money composing over Stage D): the SAME receptionist
 * device then collects a cash payment for the student it just admitted —
 * offline, through the same real outbox — and the push returns receipt
 * effects (`RCP-000001`, sync-decision §6). A SECOND receptionist device
 * captures the same student + same amount within the duplicate window →
 * `held`, NO receipt consumed. An admin resolves `confirm` → the receipt
 * numbered AT RESOLUTION is the very next in the book: gapless.
 *
 * STAGE-F EXTENSION (notifications composing over Stages D+E): the Stage-E
 * dues cron bills the Stage-D-admitted student (auto-allocating the Stage-E
 * advance credit), the fee-reminder ladder ticks on due-date+3 → outbox event
 * → dispatcher fan-out → ONE LOG-driver SMS delivery to the guardian phone
 * captured during the OFFLINE admission; and a published announcement lands
 * a teacher in-app notification row.
 *
 * STAGE-G EXTENSION (assessment composing over everything): the admin
 * schedules a test session + test (SA path); the TEACHER device enters marks
 * OFFLINE for the Stage-D-admitted student through the real outbox
 * (`marks.enterMarks`, S-category per-cell merge) → push → the admin
 * publishes (SA) → `report_cards` rows freeze the correct grade band and
 * rank 1, the `marks.result.published` event fans out to the test's teacher
 * in-app, and the report-card PDF renders from the frozen snapshot. The
 * question-bank block proves the ONLINE-ONLY half: SA-path topic/question
 * creation with trigram dedupe, finalize incrementing `usage_count`, and the
 * paper PDF — with `questions`/`papers` provably absent from the mirror.
 *
 * Tests are ORDER-DEPENDENT (outbox → push → pull is the running fixture).
 */

const INSTITUTE = "0197c600-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c600-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c600-0000-7000-8000-0000000000e2";
const RECEPTIONIST_USER = "0197c600-0000-7000-8000-0000000000e3";

const SESSION = "0197c600-0000-7000-8000-0000000000a1";
const BATCH = "0197c600-0000-7000-8000-0000000000b1";
const CLS = "0197c600-0000-7000-8000-0000000000c1";
const SEC = "0197c600-0000-7000-8000-0000000000d1";
// A second group the teacher is NOT assigned to (bucket-scoping control).
const CLS_OTHER = "0197c600-0000-7000-8000-0000000000c2";
const SEC_OTHER = "0197c600-0000-7000-8000-0000000000d2";
const STU_OTHER = "0197c600-0000-7000-8000-0000000000f5";
const SUBJ = "0197c600-0000-7000-8000-0000000000f1";
const TEACHER_ROW = "0197c600-0000-7000-8000-0000000000f2";
// Stage-G fixtures: a section-mate for meaningful ranks + a grading scheme
// matching the provisioning defaults (A+ 9000–10000 … F 0–3299).
const STU_ZARA = "0197c600-0000-7000-8000-0000000000f6";
const G_SCHEME = "0197c600-0000-7000-8000-0000000000f7";

const FIX_HLC = "0000000000000-0000-FIX";
const BUILD = "2026.07.26-1";
const SCHEMA = 2;

let superPool: Pool;
let today: CivilDate;

interface SimDevice {
  db: OfflineDb;
  reg: RegisterDeviceResponse;
  token: DeviceTokenContext;
}

let devA: SimDevice; // receptionist — captures admission + sheet + payment offline
let devB: SimDevice; // teacher — pulls the composed result, bucket-scoped
let devC: SimDevice; // receptionist #2 — the cross-device duplicate capture

// Shared ordered-test state.
let admit: AdmitStudentArgs;
let sheet: MarkSheetArgs;
let payment: RecordPaymentArgs;
let duplicate: RecordPaymentArgs;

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
    sessionId: "sess-compose",
    jti: "jti-compose",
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
  return response;
}

/** Pull every page from the device's cursor into its Dexie mirror. */
async function pullAllAndApply(
  device: SimDevice,
  requestId: string,
): Promise<void> {
  let hasMore = true;
  let page = 0;
  while (hasMore) {
    const cursor =
      (await getSyncState(device.db, "cursor")) ?? toRowVersionString(0n);
    const response: PullResponse = await pullChanges(
      device.token,
      PullRequestSchema.parse({
        deviceId: device.reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        cursor,
        scopeVersion: 1,
        epoch: 1,
      }),
      `${requestId}_p${page}`,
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
    hasMore = response.hasMore;
    page += 1;
  }
}

function effectsOf(
  result: PushResponse["results"][number] | undefined,
): Record<string, unknown> {
  if (result === undefined) return {};
  return "effects" in result ? (result.effects ?? {}) : {};
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA ??= "2";
  // Stage-F: SMS runs through the inline LOG-driver path (09 §5.1 seam).
  delete process.env.QSTASH_TOKEN;

  today = todayInZone("Asia/Karachi");
  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Compose Institute', 'stage-d-compose', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@compose.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@compose.itest", "Teacher"],
    [RECEPTIONIST_USER, "receptionist", "reception@compose.itest", "Reception"],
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
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active', $4, $4, 1, 3, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );
  for (const [id, name, level] of [
    [CLS, "6th", 6],
    [CLS_OTHER, "7th", 7],
  ] as const) {
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order,
                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $5, 1, 4, $6)`,
      [id, INSTITUTE, name, level, now, FIX_HLC],
    );
  }
  for (const [id, classId] of [
    [SEC, CLS],
    [SEC_OTHER, CLS_OTHER],
  ] as const) {
    await superPool.query(
      `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'A', 40, $4, $4, 1, 5, $5)`,
      [id, INSTITUTE, classId, now, FIX_HLC],
    );
  }
  await superPool.query(
    `INSERT INTO subjects (id, institute_id, name, code,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'English', 'ENG', $3, $3, 1, 6, $4)`,
    [SUBJ, INSTITUTE, now, FIX_HLC],
  );
  // Teacher B teaches (CLS, SEC, BATCH) — the group the student joins.
  await superPool.query(
    `INSERT INTO teachers (id, institute_id, user_id, full_name, gender, joining_date,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'Miss Farah', 'female', '2025-04-01', $4, $4, 1, 7, $5)`,
    [TEACHER_ROW, INSTITUTE, TEACHER_USER, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO teacher_assignments (id, institute_id, teacher_id, subject_id,
                                      class_id, section_id, batch_id,
                                      created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 1, 8, $9)`,
    [newId(), INSTITUTE, TEACHER_ROW, SUBJ, CLS, SEC, BATCH, now, FIX_HLC],
  );
  // Bucket-scoping control: a student enrolled in the UNASSIGNED group.
  await superPool.query(
    `INSERT INTO students (id, institute_id, full_name, gender,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Outside Group', 'male', $3, $3, 1, 9, $4)`,
    [STU_OTHER, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id, batch_id,
                              roll_no, status, enrolled_on,
                              created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, '1', 'active', '2026-04-01', $7, $7, 1, 10, $8)`,
    [newId(), INSTITUTE, STU_OTHER, CLS_OTHER, SEC_OTHER, BATCH, now, FIX_HLC],
  );
  // The institute-lifetime business-number books (provisioning defaults).
  await superPool.query(
    `INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
     VALUES ($1, 'admission', 'ADM-', 1, 6), ($1, 'receipt', 'RCP-', 1, 6),
            ($1, 'invoice', 'INV-', 1, 6)`,
    [INSTITUTE],
  );

  devA = await simDevice(RECEPTIONIST_USER, "receptionist", "req_cmp_regA");
  devB = await simDevice(TEACHER_USER, "teacher", "req_cmp_regB");
}, 120_000);

afterAll(async () => {
  devA?.db.close();
  devB?.db.close();
  devC?.db.close();
  await superPool.end();
});

describe("stage-D composition: admit offline, mark absent, teacher pulls both", () => {
  it("device A (receptionist) captures the admission AND today's sheet offline", async () => {
    admit = AdmitStudentArgsSchema.parse({
      student: {
        id: newId(),
        full_name: "Hamza Yousaf",
        father_name: "Yousaf Ali",
        gender: "male",
        date_of_birth: "2015-02-11",
        admission_date: today,
      },
      guardians: [
        {
          id: newId(),
          full_name: "Yousaf Ali",
          relationship: "father",
          is_primary: true,
          is_emergency_contact: true,
          phones: [
            {
              id: newId(),
              phone: "03217654321",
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
        batch_id: BATCH,
        enrolled_on: today,
      },
      subjects: [{ id: newId(), subject_id: SUBJ }],
    });
    await enqueueMutation(devA.db, {
      type: STUDENTS_ADMIT,
      args: admit,
      entityIds: admitEntityIds(admit),
    });

    sheet = {
      sheetType: "student",
      sheetId: newId(),
      classId: CLS,
      sectionId: SEC,
      batchId: BATCH,
      date: today,
      entries: [
        { entryId: newId(), studentId: admit.student.id, status: "absent" },
      ],
    };
    await enqueueMutation(devA.db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args: sheet,
      entityIds: [sheet.sheetId, ...sheet.entries.map((entry) => entry.entryId)],
    });

    expect(await devA.db.outbox.count()).toBe(2);
  });

  it("ONE push applies both: the sheet entry references the student minted in the same batch", async () => {
    const response = await pushOutbox(devA, "req_cmp_push");

    expect(response.results).toHaveLength(2);
    expect(response.results[0]?.status).toBe("applied");
    expect(effectsOf(response.results[0])["admissionNo"]).toBe("ADM-000001");
    expect(response.results[1]?.status).toBe("applied");

    const entry = await superPool.query(
      `SELECT e.status, e.student_id, s.roster_count, s.attendance_date::text AS date
         FROM attendance_entries e
         JOIN attendance_sheets s ON s.id = e.sheet_id
        WHERE s.id = $1`,
      [sheet.sheetId],
    );
    expect(entry.rows[0]).toMatchObject({
      status: "absent",
      student_id: admit.student.id,
      date: today,
    });
    // Roster snapshot counted the freshly-admitted student.
    expect((entry.rows[0] as { roster_count: number }).roster_count).toBe(1);
    // Watermark advanced past both — device A's outbox is clean.
    expect(await devA.db.outbox.count()).toBe(0);
  });

  it("teacher device B pulls from 0 and sees the student + the sheet, bucket-scoped", async () => {
    await pullAllAndApply(devB, "req_cmp_pullB");

    const student = await mirrorTable(devB.db, "students").get(admit.student.id);
    expect(student).toMatchObject({
      full_name: "Hamza Yousaf",
      admission_no: "ADM-000001",
    });
    const enrollment = await mirrorTable(devB.db, "enrollments").get(
      admit.enrollment.id,
    );
    expect(enrollment).toMatchObject({
      class_id: CLS,
      section_id: SEC,
      batch_id: BATCH,
      status: "active",
    });
    const sheetRow = await mirrorTable(devB.db, "attendance_sheets").get(
      sheet.sheetId,
    );
    expect(sheetRow).toMatchObject({ attendance_date: today, sheet_type: "student" });
    const entryRow = await mirrorTable(devB.db, "attendance_entries")
      .where("sheet_id")
      .equals(sheet.sheetId)
      .first();
    expect(entryRow).toMatchObject({
      student_id: admit.student.id,
      status: "absent",
    });

    // Bucket scoping bites: the student outside B's assigned groups is in
    // Postgres but NOT in B's mirror.
    const outside = await superPool.query(
      `SELECT count(*)::int AS n FROM students WHERE id = $1`,
      [STU_OTHER],
    );
    expect((outside.rows[0] as { n: number }).n).toBe(1);
    expect(await mirrorTable(devB.db, "students").get(STU_OTHER)).toBeUndefined();
  });
});

describe("stage-E composition: cash for the Stage-D-admitted student, held duplicate, gapless confirm", () => {
  const AMOUNT = "150000"; // Rs 1,500 — bigint paisa on the wire as a string

  function adminCtx(requestId: string): TenantContext {
    return { instituteId: INSTITUTE, userId: ADMIN_USER, role: "admin", requestId };
  }

  async function receiptNextValue(): Promise<number> {
    const rows = await superPool.query<{ next_value: string }>(
      `SELECT next_value FROM number_sequences
        WHERE institute_id = $1 AND kind = 'receipt'`,
      [INSTITUTE],
    );
    return Number(rows.rows[0]?.next_value ?? "0");
  }

  it("device A records the payment OFFLINE and the push returns receipt effects", async () => {
    payment = RecordPaymentArgsSchema.parse({
      paymentId: newId(),
      studentId: admit.student.id,
      amountPaisa: AMOUNT,
      method: "cash",
      collectedAt: new Date().toISOString(),
      provisionalNo: formatProvisionalNo(devA.reg.deviceCode, 1),
    });
    await enqueueMutation(devA.db, {
      type: FEES_RECORD_PAYMENT,
      args: payment,
      entityIds: recordPaymentEntityIds(payment),
    });

    const response = await pushOutbox(devA, "req_cmp_pay");
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.status).toBe("applied");
    const effects = effectsOf(response.results[0]);
    expect(effects["receiptNo"]).toBe("RCP-000001");
    // No invoices exist yet — the whole amount stays as derived credit.
    expect(effects["allocations"]).toEqual([]);
    expect(effects["creditRemainderPaisa"]).toBe(AMOUNT);

    const row = await superPool.query(
      `SELECT status, receipt_no, amount_paisa::text AS amount, student_id
         FROM fee_payments WHERE id = $1`,
      [payment.paymentId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "confirmed",
      receipt_no: "RCP-000001",
      amount: AMOUNT,
      student_id: admit.student.id,
    });
    expect(await devA.db.outbox.count()).toBe(0);
  });

  it("a SECOND device capturing the same student + amount goes HELD — no receipt consumed", async () => {
    devC = await simDevice(RECEPTIONIST_USER, "receptionist", "req_cmp_regC");
    duplicate = RecordPaymentArgsSchema.parse({
      paymentId: newId(),
      studentId: admit.student.id,
      amountPaisa: AMOUNT,
      method: "cash",
      collectedAt: new Date().toISOString(),
      provisionalNo: formatProvisionalNo(devC.reg.deviceCode, 1),
    });
    await enqueueMutation(devC.db, {
      type: FEES_RECORD_PAYMENT,
      args: duplicate,
      entityIds: recordPaymentEntityIds(duplicate),
    });

    const before = await receiptNextValue();
    const response = await pushOutbox(devC, "req_cmp_dup");
    const result = response.results[0];
    expect(result?.status).toBe("held");
    expect(result?.status === "held" && result.reason).toBe(
      "FEE_POSSIBLE_DUPLICATE",
    );

    const row = await superPool.query(
      `SELECT status, receipt_no, held_reason FROM fee_payments WHERE id = $1`,
      [duplicate.paymentId],
    );
    expect(row.rows[0]).toMatchObject({
      status: "held",
      receipt_no: null,
      held_reason: "FEE_POSSIBLE_DUPLICATE",
    });
    // THE gapless guarantee: a held payment burns NO number, writes NO money.
    expect(await receiptNextValue()).toBe(before);
    const allocations = await superPool.query(
      `SELECT count(*)::int AS n FROM payment_allocations WHERE payment_id = $1`,
      [duplicate.paymentId],
    );
    expect((allocations.rows[0] as { n: number }).n).toBe(0);
  });

  it("admin confirms the held payment — numbered AT RESOLUTION, book stays gapless", async () => {
    const resolved = await resolveHeldPayment(adminCtx("req_cmp_confirm"), {
      paymentId: duplicate.paymentId,
      resolution: "confirm",
      note: "Guardian paid twice on purpose — advance for next month",
    });
    expect(resolved.resolution).toBe("confirm");
    expect(resolved.receiptNo).toBe("RCP-000002");

    // The receipt book is contiguous 1..N — zero gaps, zero duplicates.
    const book = await superPool.query<{ receipt_no: string }>(
      `SELECT receipt_no FROM fee_payments
        WHERE institute_id = $1 AND receipt_no IS NOT NULL
        ORDER BY receipt_no`,
      [INSTITUTE],
    );
    expect(book.rows.map((row) => row.receipt_no)).toEqual([
      "RCP-000001",
      "RCP-000002",
    ]);
    expect(await receiptNextValue()).toBe(3);
    const row = await superPool.query(
      `SELECT status FROM fee_payments WHERE id = $1`,
      [duplicate.paymentId],
    );
    expect(row.rows[0]).toMatchObject({ status: "confirmed" });
  });
});

describe("stage-F composition: dues → reminder ladder → LOG SMS; publish → teacher in-app", () => {
  const STAGES = [-3, 0, 3, 7, 14] as const;

  // Deterministic ladder day: dues bill the CURRENT civil month with
  // fee_due_day 10, and the ladder ticks on the 13th → stage +3 exactly.
  let monthKey: string;
  let period: CivilDate;
  let ladderDay: CivilDate;
  // Drain clock: 12:00 PKT TOMORROW — after every emission's
  // next_attempt_at (claim is `next_attempt_at <= now`), outside quiet hours.
  let noon: Date;

  function adminCtx(requestId: string): TenantContext {
    return { instituteId: INSTITUTE, userId: ADMIN_USER, role: "admin", requestId };
  }

  it("the Stage-E dues cron bills the Stage-D-admitted student and auto-applies the Stage-E credit", async () => {
    monthKey = today.slice(0, 7);
    period = asCivilDate(`${monthKey}-01`);
    ladderDay = asCivilDate(`${monthKey}-13`);
    noon = new Date(`${addDaysCivil(today, 1)}T07:00:00.000Z`);

    await createFeeStructure(adminCtx("req_cmp_structure"), {
      name: "Class 6 monthly",
      classId: CLS,
      batchId: BATCH,
      effectiveFrom: period,
      items: [
        {
          itemType: "monthly",
          label: "Tuition",
          amountPaisa: "500000",
          recurrence: "monthly",
        },
      ],
    });

    const stats = await generateMonthlyDuesForInstitute(
      INSTITUTE,
      period,
      { feeDueDay: 10, proration: "none" },
      "req_cmp_dues",
    );
    // Hamza (class 6) is billed; 'Outside Group' (class 7) has no structure.
    expect(stats.invoicesCreated).toBe(1);

    const { rows } = await superPool.query<{
      student_id: string;
      net: string;
      paid: string;
      status: string;
      due: string;
    }>(
      `SELECT student_id, net_paisa::text AS net, paid_paisa::text AS paid,
              status, due_date::text AS due
         FROM fee_invoices WHERE institute_id = $1`,
      [INSTITUTE],
    );
    // The two Rs 1,500 Stage-E payments auto-allocate oldest-first (02 §6.6):
    // net Rs 5,000 − credit Rs 3,000 → Rs 2,000 open at the due date.
    expect(rows).toEqual([
      expect.objectContaining({
        student_id: admit.student.id,
        net: "500000",
        paid: "300000",
        status: "partially_paid",
        due: `${monthKey}-10`,
      }),
    ]);
  });

  it("the reminder ladder emits stage +3 and the drain delivers ONE LOG-driver SMS to the admission-captured guardian phone", async () => {
    const result = await runFeeRemindersForInstitute(
      INSTITUTE,
      ladderDay,
      STAGES,
      "req_cmp_ladder",
    );
    expect(result).toEqual({ invoicesSelected: 1, eventsEmitted: 1 });

    const stats = await drainOutbox({
      now: noon,
      instituteId: INSTITUTE,
      requestId: "req_cmp_drain",
    });
    // The dues-digest event (fees.invoice.generated) fans out alongside.
    expect(stats.claimed).toBe(2);
    expect(stats.processed).toBe(2);
    expect(stats.dead).toBe(0);

    const { rows } = await superPool.query<{
      channel: string;
      status: string;
      template_key: string;
      phone_e164: string | null;
      recipient_user_id: string | null;
      body: string;
    }>(
      `SELECT channel, status, template_key, phone_e164, recipient_user_id, body
         FROM notifications WHERE institute_id = $1 ORDER BY template_key`,
      [INSTITUTE],
    );

    // Dues digest → admin in-app (the row IS the delivery).
    const digest = rows.find((r) => r.template_key === "fees.dues_generated_digest");
    expect(digest).toMatchObject({
      channel: "in_app",
      status: "sent",
      recipient_user_id: ADMIN_USER,
    });

    // Reminder → the guardian phone captured during the OFFLINE admission
    // (the admit handler stored the local `0321…` number as E.164 at rest).
    const reminder = rows.find((r) => r.template_key === "fees.reminder.3");
    expect(reminder).toMatchObject({
      channel: "sms",
      status: "sent", // LOG driver ran inline — QStash unset (09 §5.1)
      phone_e164: `+92${admit.guardians[0]!.phones[0]!.phone.slice(1)}`,
    });
    expect(reminder?.body).toContain("Hamza Yousaf Rs 2,000.00");
    expect(reminder?.body).toContain("Total due Rs 2,000.00");

    const { rows: deliveries } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM notification_deliveries
        WHERE institute_id = $1 AND provider = 'log' AND status = 'sent'`,
      [INSTITUTE],
    );
    expect(deliveries[0]?.n).toBe("1");
  });

  it("publishing an announcement lands a teacher in-app notification row", async () => {
    const created = await createAnnouncement(adminCtx("req_cmp_ann"), {
      title: "Staff meeting",
      body: "Staff meeting tomorrow at 8:30am.",
      sendSms: false,
      targets: [{ targetType: "teachers" }],
      mode: "now",
    });
    expect(created.status).toBe("published");

    const stats = await drainOutbox({
      now: noon,
      instituteId: INSTITUTE,
      requestId: "req_cmp_ann_drain",
    });
    expect(stats.processed).toBe(1);
    expect(stats.dead).toBe(0);

    const { rows } = await superPool.query<{
      status: string;
      recipient_user_id: string | null;
      title: string | null;
    }>(
      `SELECT n.status, n.recipient_user_id, n.title
         FROM notifications n
         JOIN outbox_events e ON e.id = n.event_id
        WHERE n.institute_id = $1 AND e.entity_id = $2 AND n.channel = 'in_app'`,
      [INSTITUTE, created.announcementId],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        status: "sent",
        recipient_user_id: TEACHER_USER,
        title: "Staff meeting",
      }),
    ]);
  });
});

describe("stage-G composition: offline marks entry → publish → report card", () => {
  const DEFAULT_BANDS = [
    ["A+", 9000, 10000],
    ["A", 8000, 8999],
    ["B", 7000, 7999],
    ["C", 6000, 6999],
    ["D", 5000, 5999],
    ["E", 3300, 4999],
    ["F", 0, 3299],
  ] as const;

  let gSessionId: string;
  let gTestId: string;
  let marks: EnterMarksArgs;
  let hamzaCardId: string;

  function adminCtx(requestId: string): TenantContext {
    return { instituteId: INSTITUTE, userId: ADMIN_USER, role: "admin", requestId };
  }

  it("admin schedules the session + test; the teacher device captures marks OFFLINE", async () => {
    const now = new Date();
    // Grading scheme (provisioning-default bands) + a section-mate so rank 1
    // is earned against a real cohort, not a cohort of one.
    await superPool.query(
      `INSERT INTO grading_schemes (id, institute_id, name, is_default,
                                    created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, 'Default', true, $3, $3, 1, 11, $4)`,
      [G_SCHEME, INSTITUTE, now, FIX_HLC],
    );
    for (const [grade, min, max] of DEFAULT_BANDS) {
      await superPool.query(
        `INSERT INTO grading_scheme_bands (id, institute_id, grading_scheme_id,
                                           min_percent_bp, max_percent_bp, grade,
                                           created_at, updated_at, version, row_version, hlc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 1, 12, $8)`,
        [newId(), INSTITUTE, G_SCHEME, min, max, grade, now, FIX_HLC],
      );
    }
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, 'Zara Bibi', 'female', $3, $3, 1, 13, $4)`,
      [STU_ZARA, INSTITUTE, now, FIX_HLC],
    );
    // No student_subjects rows → Zara takes ALL subjects (lib/marks rule).
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id, batch_id,
                                roll_no, status, enrolled_on,
                                created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, '02', 'active', '2026-04-01', $7, $7, 1, 14, $8)`,
      [newId(), INSTITUTE, STU_ZARA, CLS, SEC, BATCH, now, FIX_HLC],
    );

    gSessionId = newId();
    const session = await createTestSession(adminCtx("req_cmp_gsession"), {
      sessionId: gSessionId,
      name: "July Monthly Test",
      sessionType: "monthly",
      gradingSchemeId: G_SCHEME,
      startDate: today,
      endDate: today,
    });
    expect(session).toEqual({ sessionId: gSessionId, alreadyExisted: false });

    gTestId = newId();
    const test = await upsertTest(adminCtx("req_cmp_gtest"), {
      testId: gTestId,
      testSessionId: gSessionId,
      subjectId: SUBJ,
      classId: CLS,
      sectionId: SEC,
      batchId: BATCH,
      testDate: today,
      durationMinutes: 60,
      totalMarks: 100,
    });
    expect(test).toMatchObject({ testId: gTestId, created: true });
    // teacher_id defaulted from teacher_assignments (08 §5.2) — this is who
    // the marks.result.published fan-out must reach.
    const testRow = await superPool.query(
      `SELECT teacher_id, test_no FROM tests WHERE id = $1`,
      [gTestId],
    );
    expect(testRow.rows[0]).toMatchObject({ teacher_id: TEACHER_ROW });

    // The TEACHER device enters the whole grid offline — one batched save.
    marks = {
      testId: gTestId,
      testSessionId: gSessionId,
      subjectId: SUBJ,
      classId: CLS,
      sectionId: SEC,
      batchId: BATCH,
      entries: [
        {
          entryId: newId(),
          studentId: admit.student.id,
          obtainedMarks: 92,
          isAbsent: false,
          remarks: "Excellent work",
        },
        {
          entryId: newId(),
          studentId: STU_ZARA,
          obtainedMarks: 55,
          isAbsent: false,
        },
      ],
    };
    await enqueueMutation(devB.db, {
      type: ENTER_MARKS_MUTATION_TYPE,
      args: marks,
      entityIds: [marks.testId, ...marks.entries.map((cell) => cell.entryId)],
    });
    expect(await devB.db.outbox.count()).toBe(1);

    const response = await pushOutbox(devB, "req_cmp_gmarks");
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.status).toBe("applied");
    // Fresh cells: the union inserts both under their client-minted ids.
    const effects = effectsOf(response.results[0]);
    expect(effects["entryIds"]).toEqual({
      [marks.entries[0]!.entryId]: marks.entries[0]!.entryId,
      [marks.entries[1]!.entryId]: marks.entries[1]!.entryId,
    });

    const cells = await superPool.query(
      `SELECT student_id, obtained_marks, is_absent
         FROM mark_entries WHERE test_session_id = $1 ORDER BY obtained_marks DESC`,
      [gSessionId],
    );
    expect(cells.rows).toEqual([
      { student_id: admit.student.id, obtained_marks: 92, is_absent: false },
      { student_id: STU_ZARA, obtained_marks: 55, is_absent: false },
    ]);
  });

  it("publish (SA path) freezes grade bands + ranks and notifies the session's teacher", async () => {
    const outcome = await publishResults(adminCtx("req_cmp_gpublish"), {
      testSessionId: gSessionId,
    });
    expect(outcome).toMatchObject({
      testSessionId: gSessionId,
      studentCount: 2,
      republished: false,
    });

    const cards = await superPool.query<{
      id: string;
      student_id: string;
      total_obtained: number;
      total_maximum: number;
      percent_bp: number;
      grade: string;
      rank_in_section: number;
    }>(
      `SELECT id, student_id, total_obtained, total_maximum, percent_bp, grade,
              rank_in_section
         FROM report_cards WHERE test_session_id = $1 ORDER BY rank_in_section`,
      [gSessionId],
    );
    // The Stage-D-admitted student: 92/100 = 9200bp → A+ band, rank 1 of 2.
    expect(cards.rows).toEqual([
      expect.objectContaining({
        student_id: admit.student.id,
        total_obtained: 92,
        total_maximum: 100,
        percent_bp: 9200,
        grade: "A+",
        rank_in_section: 1,
      }),
      expect.objectContaining({
        student_id: STU_ZARA,
        total_obtained: 55,
        total_maximum: 100,
        percent_bp: 5500,
        grade: "D",
        rank_in_section: 2,
      }),
    ]);
    hamzaCardId = cards.rows[0]!.id;

    const sessionRow = await superPool.query(
      `SELECT status, published_by FROM test_sessions WHERE id = $1`,
      [gSessionId],
    );
    expect(sessionRow.rows[0]).toMatchObject({
      status: "published",
      published_by: ADMIN_USER,
    });

    // marks.result.published fan-out → the test's teacher, in-app (08 §8).
    const drainAt = new Date(`${addDaysCivil(today, 1)}T07:00:00.000Z`);
    const stats = await drainOutbox({
      now: drainAt,
      instituteId: INSTITUTE,
      requestId: "req_cmp_gdrain",
    });
    expect(stats.dead).toBe(0);
    const { rows } = await superPool.query<{
      recipient_user_id: string | null;
      status: string;
    }>(
      `SELECT n.recipient_user_id, n.status
         FROM notifications n
         JOIN outbox_events e ON e.id = n.event_id
        WHERE n.institute_id = $1 AND e.event_type = 'marks.result.published'
          AND e.entity_id = $2`,
      [INSTITUTE, gSessionId],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        recipient_user_id: TEACHER_USER,
        status: "sent",
      }),
    ]);
  });

  it("the report-card PDF renders from the frozen snapshot", async () => {
    const data = await loadReportCardData(adminCtx("req_cmp_gcard"), hamzaCardId);
    expect(data.studentName).toBe("Hamza Yousaf");
    expect(data.underCorrection).toBe(false);
    expect(data.snapshot.totals).toEqual({
      obtained: 92,
      maximum: 100,
      percentBp: 9200,
      grade: "A+",
    });
    expect(data.snapshot.ranks.section).toEqual({ rank: 1, cohort: 2 });

    const pdf = await renderPdfToBuffer(ReportCardDocument(data));
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });
});

describe("stage-G composition: question bank is ONLINE-ONLY server work", () => {
  let topicId: string;
  let questionOneId: string;
  let questionTwoId: string;
  let paperId: string;

  function adminCtx(requestId: string): TenantContext {
    return { instituteId: INSTITUTE, userId: ADMIN_USER, role: "admin", requestId };
  }

  it("creates topic + questions via the SA path — trigram dedupe warns, never blocks", async () => {
    const topic = await createTopic(adminCtx("req_cmp_topic"), {
      subjectId: SUBJ,
      classId: null,
      name: "Grammar",
    });
    topicId = topic.topicId;

    const first = await createQuestion(adminCtx("req_cmp_q1"), {
      subjectId: SUBJ,
      topicId,
      questionType: "short",
      difficulty: "easy",
      body: "<p>Define a noun and give two examples from daily life.</p>",
      modelAnswer: "A noun is a naming word, e.g. school, teacher.",
      defaultMarks: 5,
    });
    questionOneId = first.questionId;
    expect(first.similar).toBeNull();

    // A near-identical stem lands but carries the non-blocking warning
    // (08 §4.1 — `stem_normalized` trigram GIN similarity).
    const second = await createQuestion(adminCtx("req_cmp_q2"), {
      subjectId: SUBJ,
      topicId,
      questionType: "short",
      difficulty: "easy",
      body: "<p>Define a noun and give three examples from daily life.</p>",
      modelAnswer: null,
      defaultMarks: 5,
    });
    questionTwoId = second.questionId;
    expect(second.similar?.questionId).toBe(questionOneId);
    expect(second.similar?.similarity ?? 0).toBeGreaterThanOrEqual(0.55);
  });

  it("manual paper finalize freezes the total and increments usage_count", async () => {
    const created = await createPaper(adminCtx("req_cmp_paper"), {
      subjectId: SUBJ,
      classId: CLS,
      title: "English — Unit 1 Class Test",
      durationMinutes: 60,
      totalMarks: 10,
    });
    paperId = created.paperId;
    await setPaperQuestions(adminCtx("req_cmp_lines"), {
      paperId,
      lines: [
        { questionId: questionOneId, sectionLabel: "Section A", marksOverride: null },
        { questionId: questionTwoId, sectionLabel: "Section A", marksOverride: 5 },
      ],
    });

    // Drafts cannot print (08 §4.3).
    await expect(
      loadPaperPrintData(adminCtx("req_cmp_draftprint"), paperId, {
        answerKey: false,
      }),
    ).rejects.toMatchObject({ code: "QBK_PAPER_NOT_FINALIZED" });

    const finalized = await finalizePaper(adminCtx("req_cmp_finalize"), {
      paperId,
    });
    expect(finalized).toEqual({ paperId, totalMarks: 10 });

    const usage = await superPool.query(
      `SELECT usage_count, last_used_at FROM questions WHERE id = ANY($1::uuid[])
        ORDER BY usage_count`,
      [[questionOneId, questionTwoId]],
    );
    expect(usage.rows).toHaveLength(2);
    for (const row of usage.rows as {
      usage_count: number;
      last_used_at: Date | null;
    }[]) {
      expect(row.usage_count).toBe(1);
      expect(row.last_used_at).not.toBeNull();
    }
  });

  it("the finalized paper PDF renders; question-bank tables never enter the mirror", async () => {
    const { data, filename } = await loadPaperPrintData(
      adminCtx("req_cmp_print"),
      paperId,
      { answerKey: false },
    );
    expect(filename).toContain("english");
    const pdf = await renderPdfToBuffer(PaperDocument({ data, answerKey: false }));
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    // Category O (08 §4/§6.5): no mirror stores exist for the question bank —
    // paper content and report cards never reach a device database.
    for (const table of [
      "topics",
      "questions",
      "question_options",
      "papers",
      "paper_questions",
      "report_cards",
    ]) {
      expect(MIRROR_TABLE_NAMES).not.toContain(table);
    }
  });
});
