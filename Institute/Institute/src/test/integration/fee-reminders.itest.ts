import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addDaysCivil, todayInZone, type CivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import { blindIndex, encryptPii } from "@/server/crypto/pii";
import { claimJobRun, jobPlatformContext } from "@/server/jobs/job-runs";
import {
  FEE_REMINDERS_JOB_KEY,
  runFeeRemindersForInstitute,
} from "@/server/jobs/fee-reminders";
import { drainOutbox } from "@/server/services/notifications/dispatcher";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * FEE REMINDER LADDER end-to-end (09 §5.2, 08 §1.9) against real Postgres:
 *
 * - stage selection: invoices at T-3 / due / +14 (final) on one local date;
 * - settled invoices are never selected; an invoice paid AFTER emit but
 *   BEFORE fan-out is skipped with reason 'expired' (settle-check);
 * - dedupe on re-run: the same ladder day emits nothing new;
 * - guardian-phone grouping at fan-out: two siblings sharing one phone →
 *   ONE SMS enumerating both balances; final stage → admin in-app alert;
 * - `job_runs` claim: one run per (institute, local date).
 */

const INSTITUTE = "0197f300-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197f300-0000-7000-8000-0000000000e1";

const SESSION = "0197f300-0000-7000-8000-0000000000a1";
const BATCH = "0197f300-0000-7000-8000-0000000000b1";
const CLS = "0197f300-0000-7000-8000-0000000000c1";
const SEC = "0197f300-0000-7000-8000-0000000000d1";

// S1 + S2 are siblings (one guardian phone); S3 has its own.
const S1 = "0197f300-0000-7000-8000-0000000000f1";
const S2 = "0197f300-0000-7000-8000-0000000000f2";
const S3 = "0197f300-0000-7000-8000-0000000000f3";
const ENR1 = "0197f300-0000-7000-8000-0000000000a7";
const ENR2 = "0197f300-0000-7000-8000-0000000000b7";
const ENR3 = "0197f300-0000-7000-8000-0000000000c7";

const INV_S1_T3 = "0197f300-0000-7000-8000-00000000d001"; // due today+3 → stage -3
const INV_S2_T3 = "0197f300-0000-7000-8000-00000000d002"; // sibling, same due date
const INV_S3_DUE = "0197f300-0000-7000-8000-00000000d003"; // due today → stage 0
const INV_S3_FINAL = "0197f300-0000-7000-8000-00000000d004"; // due today-14 → +14 (final)
const INV_S1_PAID = "0197f300-0000-7000-8000-00000000d005"; // settled — never selected

const SHARED_PHONE = "+923005556677";
const S3_PHONE = "+923007778899";

const FIX_HLC = "0000000000000-0000-FIX";
// The ladder day is the institute-local (PKT) today of the run, and every
// invoice due date below is derived from it. Emission stamps
// occurred_at / next_attempt_at with the REAL clock (DB `now()`), so the
// drain clock is anchored to it: 12:00 PKT TOMORROW is strictly after every
// emission on any host timezone (claim is `next_attempt_at <= now`;
// Asia/Karachi is fixed UTC+5) and outside the default 21→8 quiet window.
const TODAY = todayInZone("Asia/Karachi");
const STAGES = [-3, 0, 3, 7, 14] as const;
const NOON = new Date(`${addDaysCivil(TODAY, 1)}T07:00:00.000Z`);

let superPool: Pool;

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  delete process.env.QSTASH_TOKEN;

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Reminder Institute', 'ntf-reminders-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone, created_at, updated_at,
                                     version, row_version, hlc)
     VALUES ($1, $2, 'Asia/Karachi', $3, $3, 1, 1, $4)`,
    [newId(), INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                        created_at, updated_at, version)
     VALUES ($1, $2, 'admin', 'admin@ntf-reminders.itest', 'x', 'Admin', $3, $3, 1)`,
    [ADMIN_USER, INSTITUTE, now],
  );

  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date,
                                    is_current, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', true, $3, $3, 1, 1, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active', $4, $4, 1, 2, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO classes (id, institute_id, name, level_order, created_at,
                          updated_at, version, row_version, hlc)
     VALUES ($1, $2, '10th', 12, $3, $3, 1, 3, $4)`,
    [CLS, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'A', 40, $4, $4, 1, 4, $5)`,
    [SEC, INSTITUTE, CLS, now, FIX_HLC],
  );

  let rv = 5;
  const students: Array<[string, string, string, string]> = [
    [S1, ENR1, "Hassan Iqbal", SHARED_PHONE],
    [S2, ENR2, "Hina Iqbal", SHARED_PHONE],
    [S3, ENR3, "Zoya Tariq", S3_PHONE],
  ];
  for (const [studentId, enrollmentId, name, phone] of students) {
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                             updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'female', $4, $4, 1, $5, $6)`,
      [studentId, INSTITUTE, name, now, rv++, FIX_HLC],
    );
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id,
                                batch_id, status, enrolled_on, created_at, updated_at,
                                version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', '2026-04-01', $7, $7, 1, $8, $9)`,
      [enrollmentId, INSTITUTE, studentId, CLS, SEC, BATCH, now, rv++, FIX_HLC],
    );
    const guardianId = newId();
    await superPool.query(
      `INSERT INTO guardians (id, institute_id, student_id, full_name, relationship,
                              is_primary, created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'Guardian', 'father', true, $4, $4, 1, $5, $6)`,
      [guardianId, INSTITUTE, studentId, now, rv++, FIX_HLC],
    );
    await superPool.query(
      `INSERT INTO student_phones (id, institute_id, student_id, guardian_id, phone_enc,
                                   phone_hash, phone_last4, is_primary, sms_enabled,
                                   created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, true, $8, $8, 1, $9, $10)`,
      [
        newId(),
        INSTITUTE,
        studentId,
        guardianId,
        encryptPii(phone),
        blindIndex(phone),
        phone.slice(-4),
        now,
        rv++,
        FIX_HLC,
      ],
    );
  }

  const invoices: Array<[string, string, string, string, CivilDate, bigint, bigint]> = [
    // [id, studentId, enrollmentId, invoiceNo, dueDate, netPaisa, paidPaisa]
    [INV_S1_T3, S1, ENR1, "INV-001", addDaysCivil(TODAY, 3), 120000n, 0n],
    [INV_S2_T3, S2, ENR2, "INV-002", addDaysCivil(TODAY, 3), 80000n, 0n],
    [INV_S3_DUE, S3, ENR3, "INV-003", TODAY, 500000n, 100000n],
    [INV_S3_FINAL, S3, ENR3, "INV-004", addDaysCivil(TODAY, -14), 300000n, 0n],
    [INV_S1_PAID, S1, ENR1, "INV-005", TODAY, 90000n, 90000n],
  ];
  for (const [id, studentId, enrollmentId, no, due, net, paid] of invoices) {
    await superPool.query(
      `INSERT INTO fee_invoices (id, institute_id, student_id, enrollment_id, invoice_no,
                                 period, due_date, gross_paisa, discount_paisa, fine_paisa,
                                 net_paisa, paid_paisa, status, created_at, updated_at,
                                 version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, 0, 0, $7, $8,
               $9::fee_invoice_status, $10, $10, 1, $11, $12)`,
      [
        id,
        INSTITUTE,
        studentId,
        enrollmentId,
        no,
        due,
        net,
        paid,
        paid > 0n && paid < net ? "partially_paid" : paid >= net ? "paid" : "issued",
        now,
        rv++,
        FIX_HLC,
      ],
    );
  }
});

afterAll(async () => {
  await superPool.end();
});

describe("fee reminder ladder", () => {
  it("selects each stage's open invoices and emits dedupe-keyed events", async () => {
    const result = await runFeeRemindersForInstitute(
      INSTITUTE,
      TODAY,
      STAGES,
      "req_ladder_1",
    );
    // T-3: S1 + S2; due-day: S3 (partially paid); +14 final: S3.
    // INV_S1_PAID is settled → never selected.
    expect(result.invoicesSelected).toBe(4);
    expect(result.eventsEmitted).toBe(4);

    const { rows } = await superPool.query<{
      dedupe_key: string;
      payload: {
        stage: number;
        isFinalStage: boolean;
        amountDuePaisa: string;
      };
    }>(
      `SELECT dedupe_key, payload FROM outbox_events
        WHERE institute_id = $1 ORDER BY dedupe_key`,
      [INSTITUTE],
    );
    expect(rows.map((r) => r.dedupe_key)).toEqual([
      `fees.reminder.-3:${INV_S1_T3}`,
      `fees.reminder.-3:${INV_S2_T3}`,
      `fees.reminder.0:${INV_S3_DUE}`,
      `fees.reminder.14:${INV_S3_FINAL}`,
    ]);
    const finalEvent = rows.find((r) => r.payload.stage === 14);
    expect(finalEvent?.payload.isFinalStage).toBe(true);
    const dueEvent = rows.find((r) => r.payload.stage === 0);
    expect(dueEvent?.payload.isFinalStage).toBe(false);
    expect(dueEvent?.payload.amountDuePaisa).toBe("400000"); // net − paid
  });

  it("re-running the same ladder day emits nothing new (dedupe on re-run)", async () => {
    const rerun = await runFeeRemindersForInstitute(
      INSTITUTE,
      TODAY,
      STAGES,
      "req_ladder_2",
    );
    expect(rerun.invoicesSelected).toBe(4); // still open
    const { rows } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(rows[0]?.n).toBe("4"); // uq_outbox_events dedupe absorbed the re-run
  });

  it("fan-out groups siblings by guardian phone, escalates the final stage, and settle-checks", async () => {
    // Settle-check window: INV_S3_DUE is paid AFTER emit, BEFORE fan-out.
    await superPool.query(
      `UPDATE fee_invoices SET paid_paisa = net_paisa, status = 'paid' WHERE id = $1`,
      [INV_S3_DUE],
    );

    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_ladder_drain",
    });
    expect(stats.claimed).toBe(4);
    expect(stats.processed).toBe(4);
    expect(stats.dead).toBe(0);

    const { rows } = await superPool.query<{
      channel: string;
      status: string;
      skipped_reason: string | null;
      template_key: string;
      phone_e164: string | null;
      recipient_user_id: string | null;
      body: string;
    }>(
      `SELECT channel, status, skipped_reason, template_key, phone_e164,
              recipient_user_id, body
         FROM notifications WHERE institute_id = $1 ORDER BY template_key, channel`,
      [INSTITUTE],
    );

    // Stage -3 siblings: ONE sms row for the shared phone (dedupeScope
    // p:<phoneHash>:-3:<dueDate>) enumerating BOTH children.
    const stage3Sms = rows.filter(
      (r) => r.template_key === "fees.reminder.-3" && r.channel === "sms",
    );
    expect(stage3Sms).toHaveLength(1);
    expect(stage3Sms[0]).toMatchObject({
      status: "sent",
      phone_e164: SHARED_PHONE,
    });
    expect(stage3Sms[0]?.body).toContain("Hassan Iqbal Rs 1,200.00");
    expect(stage3Sms[0]?.body).toContain("Hina Iqbal Rs 800.00");
    expect(stage3Sms[0]?.body).toContain("Total due Rs 2,000.00");
    expect(stage3Sms[0]?.body).toContain("If already paid, please ignore");

    // Due-day invoice was settled between emit and fan-out → skipped/expired.
    const dueRows = rows.filter((r) => r.template_key === "fees.reminder.0");
    expect(dueRows).toHaveLength(1);
    expect(dueRows[0]).toMatchObject({
      channel: "sms",
      status: "skipped",
      skipped_reason: "expired",
    });

    // Final stage: guardian SMS + admin in-app defaulters escalation.
    const finalRows = rows.filter((r) => r.template_key === "fees.reminder.14");
    expect(finalRows).toHaveLength(2);
    const finalSms = finalRows.find((r) => r.channel === "sms");
    expect(finalSms).toMatchObject({ status: "sent", phone_e164: S3_PHONE });
    expect(finalSms?.body).toContain("Zoya Tariq Rs 3,000.00");
    const adminAlert = finalRows.find((r) => r.channel === "in_app");
    expect(adminAlert).toMatchObject({
      status: "sent",
      recipient_user_id: ADMIN_USER,
    });
    expect(adminAlert?.body).toContain("14 day(s) overdue");

    // LOG-driver deliveries exist for exactly the two sent SMS.
    const { rows: deliveries } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM notification_deliveries
        WHERE institute_id = $1 AND provider = 'log' AND status = 'sent'`,
      [INSTITUTE],
    );
    expect(deliveries[0]?.n).toBe("2");
  });

  it("a second fan-out day re-uses the phone-group dedupe (no duplicate SMS)", async () => {
    // Force the stage -3 sibling events back to pending: fan-out re-run.
    await superPool.query(
      `UPDATE outbox_events SET status = 'pending', next_attempt_at = now()
        WHERE institute_id = $1 AND dedupe_key LIKE 'fees.reminder.-3:%'`,
      [INSTITUTE],
    );
    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_ladder_drain_2",
    });
    expect(stats.processed).toBe(2);
    expect(stats.notificationsCreated).toBe(0);

    const { rows } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM notifications
        WHERE institute_id = $1 AND template_key = 'fees.reminder.-3'`,
      [INSTITUTE],
    );
    expect(rows[0]?.n).toBe("1");
  });

  it("job_runs gates one ladder run per (institute, local date)", async () => {
    const platformCtx = jobPlatformContext("req_ladder_claim");
    const first = await claimJobRun(
      platformCtx,
      FEE_REMINDERS_JOB_KEY,
      INSTITUTE,
      TODAY,
    );
    expect(first.runId).not.toBeNull();
    const second = await claimJobRun(
      platformCtx,
      FEE_REMINDERS_JOB_KEY,
      INSTITUTE,
      TODAY,
    );
    expect(second.runId).toBeNull(); // running/succeeded row holds the period
  });
});
