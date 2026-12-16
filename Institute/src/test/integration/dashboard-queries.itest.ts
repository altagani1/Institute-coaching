import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import { invoiceViewFromMirror } from "@/features/fees/dues-core";
import {
  readAttendanceToday,
  readBirthdays,
  readCollectionTrend,
  readExpenseBreakdown,
  readHeldCount,
  readInstituteTimezone,
  readMonthlyCollectionPair,
  readMonthlyExpensesPair,
  readOwnStudentCount,
  readPendingFees,
  readRecentAnnouncements,
  readStudentCount,
  readTeacherCount,
} from "@/server/services/dashboard/read";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * Dashboard widget queries against real Postgres + RLS (07 §6.3): the raw
 * `read*` halves of every `'use cache'` widget fn run over a seeded
 * institute and must produce exactly the numbers the fixture implies —
 * including the two binding money rules (held/voided are never income;
 * outstanding = Σ max(net − paid, 0), cross-checked against the fees
 * module's dues-core derivation) and the attendance no-sheets edge.
 *
 * All reads take civil/month arguments, so the suite is clock-independent.
 */

const INSTITUTE = "0197fd00-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197fd00-0000-7000-8000-0000000000e1";

const SESSION = "0197fd00-0000-7000-8000-0000000000a1";
const BATCH = "0197fd00-0000-7000-8000-0000000000b1";
const BATCH_CLOSED = "0197fd00-0000-7000-8000-0000000000b2";
const CLS1 = "0197fd00-0000-7000-8000-0000000000c1";
const CLS2 = "0197fd00-0000-7000-8000-0000000000c2";
const SEC1 = "0197fd00-0000-7000-8000-0000000000d1";
const SEC2 = "0197fd00-0000-7000-8000-0000000000d2";

const STU_A = "0197fd00-0000-7000-8000-0000000000f1";
const STU_B = "0197fd00-0000-7000-8000-0000000000f2";
const STU_C = "0197fd00-0000-7000-8000-0000000000f3"; // active, CLOSED batch
const STU_D = "0197fd00-0000-7000-8000-0000000000f4"; // withdrawn/inactive
const STU_X = "0197fd00-0000-7000-8000-0000000000f5"; // CLS2/SEC2

const ENR_A = "0197fd00-0000-7000-8000-0000000000a7";
const ENR_B = "0197fd00-0000-7000-8000-0000000000b7";

const CAT_RENT = "0197fd00-0000-7000-8000-0000000000ca";
const CAT_UTIL = "0197fd00-0000-7000-8000-0000000000cb";

const SHEET_1 = "0197fd00-0000-7000-8000-0000000000e5";
const SHEET_2 = "0197fd00-0000-7000-8000-0000000000e6";

const FIX_HLC = "0000000000000-0000-FIX";
const TODAY = asCivilDate("2026-07-26");
const MONTH = "2026-07";
const PREV_MONTH = "2026-06";
const TZ = "Asia/Karachi";

// Invoice fixture shared with the dues-core cross-check below.
const INVOICES = [
  { id: newId(), no: "INV-1", status: "issued", net: 100000n, paid: 0n, period: "2026-07-01" },
  { id: newId(), no: "INV-2", status: "partially_paid", net: 80000n, paid: 30000n, period: "2026-06-01" },
  { id: newId(), no: "INV-3", status: "paid", net: 50000n, paid: 50000n, period: "2026-07-01" },
  { id: newId(), no: "INV-4", status: "cancelled", net: 60000n, paid: 0n, period: "2026-07-01" },
] as const;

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
     VALUES ($1, 'Dashboard Institute', 'dashboard-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 1000, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone,
                                     created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $4, 1, 1, $5)`,
    [newId(), INSTITUTE, TZ, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                        created_at, updated_at, version)
     VALUES ($1, $2, 'admin'::user_role, 'admin@dash.itest', 'x', 'Admin', $3, $3, 1)`,
    [ADMIN_USER, INSTITUTE, now],
  );

  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date, is_current,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-01-01', '2026-12-31', true, $3, $3, 1, 2, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  let rv = 3;
  for (const [id, name, status] of [
    [BATCH, "2026-27", "active"],
    [BATCH_CLOSED, "2025-26", "closed"],
  ] as const) {
    await superPool.query(
      `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5::batch_status, $6, $6, 1, $7, $8)`,
      [id, INSTITUTE, SESSION, name, status, now, rv++, FIX_HLC],
    );
  }
  for (const [id, name, level] of [
    [CLS1, "9th", 9],
    [CLS2, "10th", 10],
  ] as const) {
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order,
                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $5, 1, $6, $7)`,
      [id, INSTITUTE, name, level, now, rv++, FIX_HLC],
    );
  }
  for (const [id, classId] of [
    [SEC1, CLS1],
    [SEC2, CLS2],
  ] as const) {
    await superPool.query(
      `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'A', 40, $4, $4, 1, $5, $6)`,
      [id, INSTITUTE, classId, now, rv++, FIX_HLC],
    );
  }

  // Teachers: 2 active + 1 resigned.
  for (const [name, status] of [
    ["Sir Kamran", "active"],
    ["Ms Nadia", "active"],
    ["Mr Gone", "resigned"],
  ] as const) {
    await superPool.query(
      `INSERT INTO teachers (id, institute_id, full_name, gender, joining_date, employment_status,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'male', '2025-01-01', $4::employment_status, $5, $5, 1, $6, $7)`,
      [newId(), INSTITUTE, name, status, now, rv++, FIX_HLC],
    );
  }

  // Students. DOB drives the birthday window; D is inactive.
  for (const [id, name, status, dob] of [
    [STU_A, "Ayesha Khan", "active", "2015-07-28"],
    [STU_B, "Bilal Ahmed", "active", "2014-08-01"],
    [STU_C, "Danish Raza", "active", "2015-07-20"],
    [STU_D, "Withdrawn Wali", "inactive", "2015-07-27"],
    [STU_X, "Xari Shah", "active", null],
  ] as const) {
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender, status, date_of_birth,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'female', $4::student_status, $5, $6, $6, 1, $7, $8)`,
      [id, INSTITUTE, name, status, dob, now, rv++, FIX_HLC],
    );
  }
  // Enrollments: A/B active in the ACTIVE batch (CLS1/SEC1); C active in the
  // CLOSED batch; D withdrawn; X active in CLS2/SEC2 (roster-fallback case).
  for (const [id, studentId, classId, secId, batchId, status, endedOn] of [
    [ENR_A, STU_A, CLS1, SEC1, BATCH, "active", null],
    [ENR_B, STU_B, CLS1, SEC1, BATCH, "active", null],
    [newId(), STU_C, CLS1, SEC1, BATCH_CLOSED, "active", null],
    [newId(), STU_D, CLS1, SEC1, BATCH, "withdrawn", "2026-06-01"],
    [newId(), STU_X, CLS2, SEC2, BATCH, "active", null],
  ] as const) {
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id, batch_id,
                                status, enrolled_on, ended_on,
                                created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, $7::enrollment_status, '2026-01-05', $8, $9, $9, 1, $10, $11)`,
      [id, INSTITUTE, studentId, classId, secId, batchId, status, endedOn, now, rv++, FIX_HLC],
    );
  }

  // Invoices (enrollment: A's for July rows, B's for the June row).
  for (const invoice of INVOICES) {
    await superPool.query(
      `INSERT INTO fee_invoices (id, institute_id, student_id, enrollment_id, invoice_no,
                                 period, due_date, gross_paisa, discount_paisa, fine_paisa,
                                 net_paisa, paid_paisa, status,
                                 created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-07-10', $7, 0, 0, $7, $8,
               $9::fee_invoice_status, $10, $10, 1, $11, $12)`,
      [
        invoice.id,
        INSTITUTE,
        // uq_fee_invoices_student_period: A and B each carry ONE live July
        // row (INV-4 is cancelled, so it sits outside the partial unique).
        ["INV-2", "INV-3"].includes(invoice.no) ? STU_B : STU_A,
        ["INV-2", "INV-3"].includes(invoice.no) ? ENR_B : ENR_A,
        invoice.no,
        invoice.period,
        invoice.net,
        invoice.paid,
        invoice.status,
        now,
        rv++,
        FIX_HLC,
      ],
    );
  }

  // Payments: two July-confirmed (one lands in July only via the Karachi
  // offset), one June-confirmed, one held, one voided.
  for (const [amount, status, collectedAt] of [
    [150000n, "confirmed", "2026-07-10T10:00:00.000Z"],
    [50000n, "confirmed", "2026-06-30T19:30:00.000Z"], // 2026-07-01 00:30 PKT
    [70000n, "confirmed", "2026-06-15T08:00:00.000Z"],
    [999900n, "held", "2026-07-11T10:00:00.000Z"],
    [888800n, "voided", "2026-07-12T10:00:00.000Z"],
  ] as const) {
    await superPool.query(
      `INSERT INTO fee_payments (id, institute_id, student_id, amount_paisa, method, status,
                                 collected_at, recorded_at,
                                 created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, 'cash'::payment_method, $5::payment_status,
               $6, $6, $7, $7, 1, $8, $9)`,
      [newId(), INSTITUTE, STU_A, amount, status, collectedAt, now, rv++, FIX_HLC],
    );
  }

  // Expenses: Rent 5000 + Utilities 1200 in July (voided excluded), 700 June.
  for (const [id, name] of [
    [CAT_RENT, "Rent"],
    [CAT_UTIL, "Utilities"],
  ] as const) {
    await superPool.query(
      `INSERT INTO expense_categories (id, institute_id, name,
                                       created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $4, 1, $5, $6)`,
      [id, INSTITUTE, name, now, rv++, FIX_HLC],
    );
  }
  for (const [categoryId, amount, status, date] of [
    [CAT_RENT, 500000n, "approved", "2026-07-01"],
    [CAT_UTIL, 120000n, "recorded", "2026-07-15"],
    [CAT_RENT, 999999n, "voided", "2026-07-20"],
    [CAT_RENT, 70000n, "approved", "2026-06-30"],
  ] as const) {
    await superPool.query(
      `INSERT INTO expense_vouchers (id, institute_id, category_id, amount_paisa, expense_date,
                                     method, status,
                                     created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, 'cash'::payment_method, $6::voucher_status,
               $7, $7, 1, $8, $9)`,
      [newId(), INSTITUTE, categoryId, amount, date, status, now, rv++, FIX_HLC],
    );
  }

  // Attendance for TODAY: sheet 1 (CLS1/SEC1, roster snapshot 3) with one
  // absent, one late and one explicit present override; sheet 2 (CLS2/SEC2,
  // NULL roster → date-sensitive enrollment fallback = 1) with no entries.
  await superPool.query(
    `INSERT INTO attendance_sheets (id, institute_id, sheet_type, class_id, section_id, batch_id,
                                    attendance_date, roster_count, marked_by,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'student'::attendance_sheet_type, $3, $4, $5, $6, 3, $7, $8, $8, 1, $9, $10)`,
    [SHEET_1, INSTITUTE, CLS1, SEC1, BATCH, TODAY, ADMIN_USER, now, rv++, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO attendance_sheets (id, institute_id, sheet_type, class_id, section_id, batch_id,
                                    attendance_date, roster_count, marked_by,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'student'::attendance_sheet_type, $3, $4, $5, $6, NULL, $7, $8, $8, 1, $9, $10)`,
    [SHEET_2, INSTITUTE, CLS2, SEC2, BATCH, TODAY, ADMIN_USER, now, rv++, FIX_HLC],
  );
  for (const [studentId, status] of [
    [STU_A, "absent"],
    [STU_B, "late"],
    [STU_C, "present"], // explicit correction — never a deviation
  ] as const) {
    await superPool.query(
      `INSERT INTO attendance_entries (id, institute_id, sheet_id, student_id, status,
                                       created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5::attendance_status, $6, $6, 1, $7, $8)`,
      [newId(), INSTITUTE, SHEET_1, studentId, status, now, rv++, FIX_HLC],
    );
  }

  // Announcements: 2 live published, 1 expired, 1 draft.
  for (const [title, status, publishAt, expiresAt] of [
    ["Summer camp", "published", "2026-07-20T08:00:00.000Z", null],
    ["Fee deadline", "published", "2026-07-22T08:00:00.000Z", "2099-01-01T00:00:00.000Z"],
    ["Old news", "published", "2026-06-01T08:00:00.000Z", "2026-07-01T00:00:00.000Z"],
    ["Unpublished", "draft", null, null],
  ] as const) {
    await superPool.query(
      `INSERT INTO announcements (id, institute_id, title, body, status, publish_at, expires_at,
                                  created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'body', $4::announcement_status, $5, $6, $7, $7, 1, $8, $9)`,
      [newId(), INSTITUTE, title, status, publishAt, expiresAt, now, rv++, FIX_HLC],
    );
  }
}, 120_000);

afterAll(async () => {
  await superPool.end();
});

describe("dashboard widget reads (seeded institute, RLS live)", () => {
  it("resolves the institute timezone (settings tag scope)", async () => {
    expect(await readInstituteTimezone(INSTITUTE)).toBe(TZ);
  });

  it("#1 counts distinct active enrollments in ACTIVE batches only", async () => {
    // A + B (active batch) + X (active batch) — C's closed batch and D's
    // withdrawn enrollment are excluded.
    expect(await readStudentCount(INSTITUTE)).toEqual({ value: 3 });
  });

  it("#1t teacher own-scope count filters to the assigned triples", async () => {
    expect(
      await readOwnStudentCount(INSTITUTE, [
        { classId: CLS1, sectionId: SEC1, batchId: BATCH },
      ]),
    ).toEqual({ value: 2 });
    expect(await readOwnStudentCount(INSTITUTE, [])).toEqual({ value: 0 });
  });

  it("#2 counts active teachers", async () => {
    expect(await readTeacherCount(INSTITUTE)).toEqual({ value: 2 });
  });

  it("#3 sums confirmed payments by civil month in the institute tz — held/voided never count", async () => {
    // 1500.00 (Jul 10) + 500.00 (Jun 30 19:30Z = Jul 1 00:30 PKT); both
    // months resolve in ONE transaction (the widget's MoM pair).
    expect(
      await readMonthlyCollectionPair(INSTITUTE, MONTH, PREV_MONTH, TZ),
    ).toEqual({ paisa: 200000, previousPaisa: 70000 });
  });

  it("#4 sums non-voided vouchers per month (MoM pair, one transaction)", async () => {
    expect(await readMonthlyExpensesPair(INSTITUTE, MONTH, PREV_MONTH)).toEqual({
      paisa: 620000,
      previousPaisa: 70000,
    });
  });

  it("#5 outstanding = Σ max(net − paid, 0) over open invoices, with the MoM cohort split", async () => {
    expect(await readPendingFees(INSTITUTE, MONTH, PREV_MONTH)).toEqual({
      outstandingPaisa: 150000,
      openInvoices: 2,
      currentMonthOutstandingPaisa: 100000,
      previousMonthOutstandingPaisa: 50000,
    });
  });

  it("#5x cross-checks the outstanding math against dues-core", async () => {
    // Rebuild the fixture as mirror-row images and derive the remainder via
    // the fees module's own helper — the binding formula owner (08 §1.6).
    let expected = 0n;
    for (const invoice of INVOICES) {
      const view = invoiceViewFromMirror(
        {
          id: invoice.id,
          invoice_no: invoice.no,
          status: invoice.status,
          net_paisa: invoice.net.toString(),
          paid_paisa: invoice.paid.toString(),
          gross_paisa: invoice.net.toString(),
          discount_paisa: "0",
          fine_paisa: "0",
          period: invoice.period,
          due_date: "2026-07-10",
          created_at: "2026-07-01T00:00:00Z",
        },
        TODAY,
      );
      if (view.status === "issued" || view.status === "partially_paid") {
        expected += view.remainderPaisa;
      }
    }
    const stat = await readPendingFees(INSTITUTE, MONTH, PREV_MONTH);
    expect(BigInt(stat.outstandingPaisa)).toBe(expected);
  });

  it("#6 buckets the 6-month trend with zero-filled months", async () => {
    expect(
      await readCollectionTrend(INSTITUTE, ["2026-05", "2026-06", "2026-07"], TZ),
    ).toEqual([
      { month: "2026-05", collectedPaisa: 0 },
      { month: "2026-06", collectedPaisa: 70000 },
      { month: "2026-07", collectedPaisa: 200000 },
    ]);
  });

  it("#7 slices the month's expenses by category, largest first", async () => {
    expect(await readExpenseBreakdown(INSTITUTE, MONTH)).toEqual([
      { categoryId: CAT_RENT, category: "Rent", amountPaisa: 500000 },
      { categoryId: CAT_UTIL, category: "Utilities", amountPaisa: 120000 },
    ]);
  });

  it("#8 rolls up today's sheets — roster snapshot, enrollment fallback, present overrides", async () => {
    const summary = await readAttendanceToday(INSTITUTE, TODAY, null);
    expect(summary).toEqual({
      sheetsMarked: 2,
      roster: 4, // 3 (snapshot) + 1 (CLS2/SEC2 active-on-date fallback)
      present: 2, // (3 − absent − late) + 1
      absent: 1,
      late: 1,
      leave: 0,
      halfDay: 0,
      percentage: 75, // (2 + 1 + 0) / 4 — 07 §5.7
    });
  });

  it("#8t teacher variant sees own sections only", async () => {
    const summary = await readAttendanceToday(INSTITUTE, TODAY, [
      { classId: CLS1, sectionId: SEC1, batchId: BATCH },
    ]);
    expect(summary.sheetsMarked).toBe(1);
    expect(summary.roster).toBe(3);
    expect(await readAttendanceToday(INSTITUTE, TODAY, [])).toMatchObject({
      sheetsMarked: 0,
      percentage: null,
    });
  });

  it("#8e no sheets on a day ⇒ zeros and a NULL percentage (no sheet ⇒ no data)", async () => {
    const summary = await readAttendanceToday(
      INSTITUTE,
      asCivilDate("2026-07-25"),
      null,
    );
    expect(summary.sheetsMarked).toBe(0);
    expect(summary.percentage).toBeNull();
  });

  it("#9 counts held payments", async () => {
    expect(await readHeldCount(INSTITUTE)).toEqual({ count: 1 });
  });

  it("#10 birthdays: 7-day month/day window, active students only", async () => {
    const items = await readBirthdays(INSTITUTE, TODAY);
    expect(items.map((i) => [i.name, i.day])).toEqual([
      ["Ayesha Khan", "2026-07-28"],
      ["Bilal Ahmed", "2026-08-01"],
    ]);
  });

  it("#11 recent announcements: latest published, expired/draft excluded", async () => {
    const items = await readRecentAnnouncements(
      INSTITUTE,
      new Date("2026-07-26T12:00:00.000Z"),
    );
    expect(items.map((i) => i.title)).toEqual(["Fee deadline", "Summer camp"]);
  });
});
