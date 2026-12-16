import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import { invoiceViewFromMirror } from "@/features/fees/dues-core";
import type { TenantContext } from "@/server/db/tenant";
import { resolveAttendanceRegister } from "@/server/services/reports/attendance";
import { loadDefaulters } from "@/server/services/reports/fees";
import { loadMonthlyFinance } from "@/server/services/reports/finance";
import { resolveStudentsRoster } from "@/server/services/reports/students";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * Report resolvers against real Postgres + RLS (08 §7.2): four
 * representative resolvers run over a seeded institute shaped like the demo
 * seed (60 students, 6 sections) and must produce exactly the numbers the
 * fixture implies —
 * - students-roster row count = 60 (the demo-seed contract);
 * - attendance-register grid math under the exception model (07 §5.2),
 *   including explicit present overrides and the binding % formula;
 * - defaulters aging cross-checked against the fees module's dues-core
 *   derivation (outstanding = Σ max(net − paid, 0), overdue only);
 * - P&L months reconcile with monthly_finance_summaries snapshots verbatim,
 *   open month computed live and flagged provisional.
 */

const INSTITUTE = "0197fe00-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197fe00-0000-7000-8000-0000000000e1";
const SESSION = "0197fe00-0000-7000-8000-0000000000a1";
const BATCH = "0197fe00-0000-7000-8000-0000000000b1";
const CAT_RENT = "0197fe00-0000-7000-8000-0000000000ca";

const FIX_HLC = "0000000000000-0000-FIX";
const TZ = "Asia/Karachi";
const AS_OF = asCivilDate("2026-07-27");

const ctx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "reports-itest",
};

interface FixtureStudent {
  id: string;
  enrollmentId: string;
  rollNo: string;
  name: string;
}

const sections: {
  id: string;
  classId: string;
  name: string;
  students: FixtureStudent[];
}[] = [];
let rv = 10;

// Overdue invoice fixture (shared with the dues-core cross-check): as of
// 2026-07-27 → 17 days (1–30 bucket), 56 days (31–60), 103 days (90+).
const INVOICES = [
  { no: "INV-1", due: "2026-07-10", net: 250000n, paid: 0n, status: "issued" },
  {
    no: "INV-2",
    due: "2026-06-01",
    net: 180000n,
    paid: 80000n,
    status: "partially_paid",
  },
  { no: "INV-3", due: "2026-04-15", net: 90000n, paid: 0n, status: "issued" },
  // Settled + cancelled rows must NOT count as dues.
  { no: "INV-4", due: "2026-06-01", net: 70000n, paid: 70000n, status: "paid" },
  {
    no: "INV-5",
    due: "2026-05-01",
    net: 60000n,
    paid: 0n,
    status: "cancelled",
  },
  // Not yet due as of 2026-07-27 — outstanding but NOT a defaulter row.
  { no: "INV-6", due: "2026-08-10", net: 40000n, paid: 0n, status: "issued" },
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
  const now = new Date("2026-07-27T09:00:00+05:00");

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Reports Institute', 'reports-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 100000, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone,
                                     created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $4, 1, ${rv++}, $5)`,
    [newId(), INSTITUTE, TZ, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                        created_at, updated_at, version)
     VALUES ($1, $2, 'admin'::user_role, 'admin@reports.itest', 'x', 'Admin', $3, $3, 1)`,
    [ADMIN_USER, INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date, is_current,
                                    created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', true, $3, $3, 1, ${rv++}, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active'::batch_status, $4, $4, 1, ${rv++}, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );

  // 3 classes × 2 sections × 10 students = the demo seed's 60-student shape.
  for (const [classIndex, className] of ["9th", "10th", "11th"].entries()) {
    const classId = newId();
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order,
                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $5, 1, ${rv++}, $6)`,
      [classId, INSTITUTE, className, 11 + classIndex, now, FIX_HLC],
    );
    for (const sectionName of ["A", "B"]) {
      const sectionId = newId();
      await superPool.query(
        `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                               created_at, updated_at, version, row_version, hlc)
         VALUES ($1, $2, $3, $4, 40, $5, $5, 1, ${rv++}, $6)`,
        [sectionId, INSTITUTE, classId, sectionName, now, FIX_HLC],
      );
      const students: FixtureStudent[] = [];
      for (let i = 1; i <= 10; i += 1) {
        const studentId = newId();
        const enrollmentId = newId();
        const name = `Student ${className}${sectionName}-${String(i).padStart(2, "0")}`;
        await superPool.query(
          `INSERT INTO students (id, institute_id, admission_no, full_name, father_name, gender,
                                 admission_date, status, created_at, updated_at, version, row_version, hlc)
           VALUES ($1, $2, $3, $4, 'Father', 'male'::gender, '2026-04-10', 'active'::student_status,
                   $5, $5, 1, ${rv++}, $6)`,
          [
            studentId,
            INSTITUTE,
            `ADM-${classIndex}${sectionName}${String(i).padStart(2, "0")}`,
            name,
            now,
            FIX_HLC,
          ],
        );
        await superPool.query(
          `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id, batch_id,
                                    roll_no, status, enrolled_on, created_at, updated_at, version,
                                    row_version, hlc)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'active'::enrollment_status, '2026-04-10',
                   $8, $8, 1, ${rv++}, $9)`,
          [
            enrollmentId,
            INSTITUTE,
            studentId,
            classId,
            sectionId,
            BATCH,
            String(i).padStart(2, "0"),
            now,
            FIX_HLC,
          ],
        );
        students.push({
          id: studentId,
          enrollmentId,
          rollNo: String(i).padStart(2, "0"),
          name,
        });
      }
      sections.push({ id: sectionId, classId, name: sectionName, students });
    }
  }

  // -- Attendance: section 9th-A, three marked days in 2026-07 --------------
  const groupA = sections[0];
  if (groupA === undefined) throw new Error("fixture: no section");
  const s = groupA.students;
  const sheetDays: [string, { studentIndex: number; status: string }[]][] = [
    [
      "2026-07-01",
      [
        { studentIndex: 0, status: "absent" },
        { studentIndex: 1, status: "late" },
      ],
    ],
    ["2026-07-02", [{ studentIndex: 2, status: "leave" }]],
    // Explicit present OVERRIDE entry (07 §5.2): must count as present.
    ["2026-07-03", [{ studentIndex: 0, status: "present" }]],
  ];
  for (const [day, exceptions] of sheetDays) {
    const sheetId = newId();
    await superPool.query(
      `INSERT INTO attendance_sheets (id, institute_id, sheet_type, class_id, section_id, batch_id,
                                      attendance_date, roster_count, marked_by,
                                      created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, 'student'::attendance_sheet_type, $3, $4, $5, $6, 10, $7,
               $8, $8, 1, ${rv++}, $9)`,
      [
        sheetId,
        INSTITUTE,
        groupA.classId,
        groupA.id,
        BATCH,
        day,
        ADMIN_USER,
        now,
        FIX_HLC,
      ],
    );
    for (const exception of exceptions) {
      const student = s[exception.studentIndex];
      if (student === undefined) throw new Error("fixture: student index");
      await superPool.query(
        `INSERT INTO attendance_entries (id, institute_id, sheet_id, student_id, status,
                                         created_at, updated_at, version, row_version, hlc)
         VALUES ($1, $2, $3, $4, $5::attendance_status, $6, $6, 1, ${rv++}, $7)`,
        [
          newId(),
          INSTITUTE,
          sheetId,
          student.id,
          exception.status,
          now,
          FIX_HLC,
        ],
      );
    }
  }

  // -- Fees: overdue invoice book on student 9A-01 ---------------------------
  const debtor = s[0];
  if (debtor === undefined) throw new Error("fixture: debtor");
  for (const invoice of INVOICES) {
    await superPool.query(
      `INSERT INTO fee_invoices (id, institute_id, student_id, enrollment_id, invoice_no, period,
                                 due_date, gross_paisa, discount_paisa, fine_paisa, net_paisa,
                                 paid_paisa, status, created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, 0, 0, $7, $8, $9::fee_invoice_status,
               $10, $10, 1, ${rv++}, $11)`,
      [
        newId(),
        INSTITUTE,
        debtor.id,
        debtor.enrollmentId,
        invoice.no,
        invoice.due,
        invoice.net.toString(),
        invoice.paid.toString(),
        invoice.status,
        now,
        FIX_HLC,
      ],
    );
  }
  await superPool.query(
    `INSERT INTO fee_follow_ups (id, institute_id, student_id, note, created_at, updated_at, version)
     VALUES ($1, $2, $3, 'Promised by Friday', $4, $4, 1)`,
    [newId(), INSTITUTE, debtor.id, now],
  );

  // -- Finance: closed-month snapshots + live July ---------------------------
  await superPool.query(
    `INSERT INTO expense_categories (id, institute_id, name, created_at, updated_at, version,
                                     row_version, hlc)
     VALUES ($1, $2, 'Rent', $3, $3, 1, ${rv++}, $4)`,
    [CAT_RENT, INSTITUTE, now, FIX_HLC],
  );
  const snapshots = [
    {
      period: "2026-05-01",
      billed: 900000n,
      collected: 700000n,
      outstanding: 200000n,
      expenses: 300000n,
    },
    {
      period: "2026-06-01",
      billed: 950000n,
      collected: 800000n,
      outstanding: 350000n,
      expenses: 320000n,
    },
  ];
  for (const snapshot of snapshots) {
    await superPool.query(
      `INSERT INTO monthly_finance_summaries (id, institute_id, period, fees_billed_paisa,
                                              fees_collected_paisa, fees_outstanding_paisa,
                                              expense_total_paisa, expense_by_category, net_paisa,
                                              computed_at, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $10, $10, 1)`,
      [
        newId(),
        INSTITUTE,
        snapshot.period,
        snapshot.billed.toString(),
        snapshot.collected.toString(),
        snapshot.outstanding.toString(),
        snapshot.expenses.toString(),
        JSON.stringify({ [CAT_RENT]: snapshot.expenses.toString() }),
        (snapshot.collected - snapshot.expenses).toString(),
        now,
      ],
    );
  }
  // Live July: one confirmed payment (recorded in July) + one voucher.
  await superPool.query(
    `INSERT INTO fee_payments (id, institute_id, student_id, amount_paisa, method, status,
                               receipt_no, collected_at, recorded_at,
                               created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 50000, 'cash'::payment_method, 'confirmed'::payment_status,
             'RCP-000001', $4, $4, $4, $4, 1, ${rv++}, $5)`,
    [
      newId(),
      INSTITUTE,
      debtor.id,
      new Date("2026-07-05T11:00:00+05:00"),
      FIX_HLC,
    ],
  );
  await superPool.query(
    `INSERT INTO expense_vouchers (id, institute_id, category_id, voucher_no, amount_paisa,
                                   expense_date, method, status,
                                   created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'V-000001', 30000, '2026-07-06', 'cash'::payment_method,
             'approved'::voucher_status, $4, $4, 1, ${rv++}, $5)`,
    [newId(), INSTITUTE, CAT_RENT, now, FIX_HLC],
  );
}, 120_000);

afterAll(async () => {
  await superPool.end();
});

describe("students-roster resolver", () => {
  it("counts exactly the 60 seeded students, filterable by class", async () => {
    const roster = await resolveStudentsRoster(ctx, {});
    expect(roster.sections[0]?.rows).toHaveLength(60);

    const firstClass = sections[0];
    if (firstClass === undefined) throw new Error("fixture: no section");
    const filtered = await resolveStudentsRoster(ctx, {
      classId: firstClass.classId,
    });
    expect(filtered.sections[0]?.rows).toHaveLength(20);

    const oneSection = await resolveStudentsRoster(ctx, {
      sectionId: firstClass.id,
    });
    expect(oneSection.sections[0]?.rows).toHaveLength(10);
  });
});

describe("attendance-register resolver (grid math)", () => {
  it("derives marks from exceptions and the binding % formula", async () => {
    const groupA = sections[0];
    if (groupA === undefined) throw new Error("fixture: no section");
    const register = await resolveAttendanceRegister(ctx, {
      sectionId: groupA.id,
      month: "2026-07",
    });

    const section = register.sections[0];
    expect(section).toBeDefined();
    // Roll + Student + 3 day columns + P A L Lv H %.
    expect(section?.columns).toHaveLength(2 + 3 + 6);
    expect(section?.columns.map((c) => c.header).slice(2, 5)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(section?.rows).toHaveLength(10);

    const rowFor = (roll: string) =>
      section?.rows.find((row) => row[0] === roll);

    // Student 01: absent day1, explicit present override day3 → A P P.
    const student1 = rowFor("01");
    expect(student1?.slice(2, 5)).toEqual(["A", "P", "P"]);
    expect(student1?.slice(5, 11)).toEqual([2, 1, 0, 0, 0, 66.7]);

    // Student 02: late day1 → L P P; late counts as present in %.
    const student2 = rowFor("02");
    expect(student2?.slice(2, 5)).toEqual(["L", "P", "P"]);
    expect(student2?.slice(5, 11)).toEqual([2, 0, 1, 0, 0, 100]);

    // Student 03: leave day2 → P Lv P; leave excused from the denominator.
    const student3 = rowFor("03");
    expect(student3?.slice(2, 5)).toEqual(["P", "Lv", "P"]);
    expect(student3?.slice(5, 11)).toEqual([2, 0, 0, 1, 0, 100]);

    // Everyone else: fully present.
    const student4 = rowFor("04");
    expect(student4?.slice(2, 5)).toEqual(["P", "P", "P"]);
    expect(student4?.slice(5, 11)).toEqual([3, 0, 0, 0, 0, 100]);
  });
});

describe("defaulters-aging resolver vs dues-core", () => {
  it("matches the fees module's outstanding derivation and buckets by age", async () => {
    const defaulters = await loadDefaulters(ctx, {}, AS_OF);
    expect(defaulters).toHaveLength(1);
    const row = defaulters[0];
    if (row === undefined) throw new Error("no defaulter row");

    // Cross-check: dues-core over the same invoice book (mirror-shaped).
    const dueFromCore = INVOICES.map((invoice) =>
      invoiceViewFromMirror(
        {
          id: invoice.no,
          invoice_no: invoice.no,
          period: null,
          due_date: invoice.due,
          gross_paisa: invoice.net.toString(),
          discount_paisa: "0",
          fine_paisa: "0",
          net_paisa: invoice.net.toString(),
          paid_paisa: invoice.paid.toString(),
          status: invoice.status,
          created_at: "2026-04-01T00:00:00.000Z",
        },
        AS_OF,
      ),
    )
      .filter((view) => view.overdue)
      .reduce((sum, view) => sum + view.remainderPaisa, 0n);

    expect(row.totalDuePaisa).toBe(dueFromCore);
    expect(row.invoiceCount).toBe(3);
    expect(row.bucket30Paisa).toBe(250000n); // INV-1, 17 days
    expect(row.bucket60Paisa).toBe(100000n); // INV-2 remainder, 56 days
    expect(row.bucket90Paisa).toBe(0n);
    expect(row.bucket90PlusPaisa).toBe(90000n); // INV-3, 103 days
    expect(row.oldestDueDate).toBe("2026-04-15");
    expect(row.lastFollowUp).toBe("Promised by Friday");
  });
});

describe("profit-loss resolver vs monthly_finance_summaries", () => {
  it("reads closed months verbatim from snapshots and computes the open month live", async () => {
    const months = await loadMonthlyFinance(ctx, [
      "2026-05",
      "2026-06",
      "2026-07",
    ]);
    expect(months.map((month) => month.month)).toEqual([
      "2026-05",
      "2026-06",
      "2026-07",
    ]);

    const may = months[0];
    expect(may?.provisional).toBe(false);
    expect(may?.billedPaisa).toBe(900000n);
    expect(may?.collectedPaisa).toBe(700000n);
    expect(may?.outstandingPaisa).toBe(200000n);
    expect(may?.expensePaisa).toBe(300000n);
    expect(may?.netPaisa).toBe(400000n);
    expect(may?.expenseByCategory).toEqual({ Rent: 300000n });

    const june = months[1];
    expect(june?.provisional).toBe(false);
    expect(june?.netPaisa).toBe(800000n - 320000n);

    // Open month: live figures, flagged provisional.
    const july = months[2];
    expect(july?.provisional).toBe(true);
    expect(july?.collectedPaisa).toBe(50000n);
    expect(july?.expensePaisa).toBe(30000n);
    expect(july?.netPaisa).toBe(20000n);
    expect(july?.expenseByCategory).toEqual({ Rent: 30000n });
    // Outstanding: Σ max(net − paid, 0) over open invoices (INV-1,2,3,6).
    expect(july?.outstandingPaisa).toBe(250000n + 100000n + 90000n + 40000n);
  });
});
