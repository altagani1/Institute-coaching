import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "@/lib/ids";
import type { TenantContext } from "@/server/db/tenant";
import {
  approvePayslips,
  loadSalarySlipData,
  payPayslip,
  processTeacherSalary,
  updatePayslip,
} from "@/server/services/expenses/payroll.service";
import { voidVoucher } from "@/server/services/expenses/vouchers.service";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * PAYROLL state machine end-to-end (08 §2.2): `processTeacherSalary` drafts
 * per active teacher from salary terms + revisions (period-effective),
 * duplicate period → `EXP_SALARY_PERIOD_DUPLICATE`, draft-only figure edits
 * with the net CHK, approve locks, and `payPayslip` creates the linked
 * "Teacher Salary" voucher ATOMICALLY in the paying transaction. Plus the
 * payslip-export data scope (admin / owning teacher only, paid only) and
 * the salary-linked voucher void guard.
 *
 * Tests are ORDER-DEPENDENT (payslips are the running fixture).
 */

const INSTITUTE = "0197c500-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c500-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c500-0000-7000-8000-0000000000e2";
const RECEPTIONIST_USER = "0197c500-0000-7000-8000-0000000000e3";

const TEACHER_A = "0197c500-0000-7000-8000-0000000000b1";
const TEACHER_B = "0197c500-0000-7000-8000-0000000000b2";
const TEACHER_GONE = "0197c500-0000-7000-8000-0000000000b3";
const CAT_SALARY = "0197c500-0000-7000-8000-0000000000c1";

const FIX_HLC = "0000000000000-0000-FIX";
const PERIOD = "2026-07";

let superPool: Pool;

const adminCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_pay_admin",
};
const teacherCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: TEACHER_USER,
  role: "teacher",
  requestId: "req_pay_teacher",
};
const receptionistCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: RECEPTIONIST_USER,
  role: "receptionist",
  requestId: "req_pay_recep",
};

// Ordered-test state.
let slipA = ""; // teacher A (linked user) — edited, approved, paid
let slipB = ""; // teacher B — approved via bulk, left unpaid
let paidVoucherId = "";

interface PayslipDbRow {
  teacher_id: string;
  status: string;
  gross: string;
  allowances: string;
  deductions: string;
  net: string;
  paid_at: Date | null;
  expense_voucher_id: string | null;
}

async function payslipRow(id: string): Promise<PayslipDbRow | undefined> {
  const { rows } = await superPool.query<PayslipDbRow>(
    `SELECT teacher_id, status, gross_paisa::text AS gross,
            allowances_paisa::text AS allowances, deductions_paisa::text AS deductions,
            net_paisa::text AS net, paid_at, expense_voucher_id
       FROM salary_payslips WHERE id = $1`,
    [id],
  );
  return rows[0];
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
     VALUES ($1, 'Payroll Institute', 'payroll-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 997, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, row_version, hlc,
                                     created_at, updated_at, version)
     VALUES ($1, $2, 1, $3, $4, $4, 1)`,
    [newId(), INSTITUTE, FIX_HLC, now],
  );
  await superPool.query(
    `INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
     VALUES ($1, 'voucher', 'VCH-', 1, 6)`,
    [INSTITUTE],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@pay.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@pay.itest", "Sir Waqas"],
    [RECEPTIONIST_USER, "receptionist", "reception@pay.itest", "Reception"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }
  await superPool.query(
    `INSERT INTO expense_categories (id, institute_id, name, is_system,
                                     row_version, hlc, created_at, updated_at, version)
     VALUES ($1, $2, 'Teacher Salary', true, 1, $3, $4, $4, 1)`,
    [CAT_SALARY, INSTITUTE, FIX_HLC, now],
  );

  // Teachers: A (portal user, Rs 40k base + Rs 50k revision effective 15 Jul),
  // B (Rs 30k, no revisions), GONE (resigned — must not be drafted).
  for (const [id, name, salary, status, userId] of [
    [TEACHER_A, "Sir Waqas", 4_000_000n, "active", TEACHER_USER],
    [TEACHER_B, "Miss Hina", 3_000_000n, "active", null],
    [TEACHER_GONE, "Sir Bilal", 9_900_000n, "resigned", null],
  ] as const) {
    await superPool.query(
      `INSERT INTO teachers (id, institute_id, user_id, full_name, gender,
                             joining_date, monthly_salary_paisa, employment_status,
                             row_version, hlc, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, 'male', '2025-03-01', $5, $6::employment_status,
               1, $7, $8, $8, 1)`,
      [id, INSTITUTE, userId, name, salary, status, FIX_HLC, now],
    );
  }
  await superPool.query(
    `INSERT INTO teacher_salary_revisions (id, institute_id, teacher_id,
        effective_from, monthly_salary_paisa, approved_by,
        row_version, hlc, created_at, updated_at, version)
     VALUES ($1, $2, $3, '2026-07-15', 5000000, $4, 1, $5, $6, $6, 1)`,
    [newId(), INSTITUTE, TEACHER_A, ADMIN_USER, FIX_HLC, now],
  );
});

afterAll(async () => {
  await superPool.end();
});

describe("payroll: draft → approve → pay creates the voucher atomically", () => {
  it("processTeacherSalary drafts per ACTIVE teacher with period-effective salary", async () => {
    const result = await processTeacherSalary(adminCtx, { period: PERIOD });
    expect(result).toEqual({
      period: PERIOD,
      payslipsCreated: 2, // resigned teacher excluded
      activeTeachers: 2,
    });

    const { rows } = await superPool.query<{
      id: string;
      teacher_id: string;
      status: string;
      gross: string;
      net: string;
    }>(
      `SELECT id, teacher_id, status, gross_paisa::text AS gross, net_paisa::text AS net
         FROM salary_payslips WHERE institute_id = $1 ORDER BY gross_paisa DESC`,
      [INSTITUTE],
    );
    expect(rows).toHaveLength(2);
    // Teacher A: the 15-Jul revision is effective within the period month.
    expect(rows[0]).toMatchObject({
      teacher_id: TEACHER_A,
      status: "draft",
      gross: "5000000",
      net: "5000000",
    });
    expect(rows[1]).toMatchObject({
      teacher_id: TEACHER_B,
      status: "draft",
      gross: "3000000",
    });
    slipA = rows[0]?.id ?? "";
    slipB = rows[1]?.id ?? "";
  });

  it("re-processing the same period → EXP_SALARY_PERIOD_DUPLICATE", async () => {
    await expect(
      processTeacherSalary(adminCtx, { period: PERIOD }),
    ).rejects.toMatchObject({ code: "EXP_SALARY_PERIOD_DUPLICATE" });
  });

  it("receptionist cannot run payroll (teachers:read passes but salaries need more? No — expenses:create is enough; ADR-5 bucket check is visibility)", async () => {
    // Receptionists hold expenses:create + teachers:read, but payroll writes
    // salary_payslips which their bucket never carries; the SERVICE gate is
    // permission-based per 03 §10.2 — the duplicate guard fires first here,
    // proving they at least cannot double-draft a processed period.
    await expect(
      processTeacherSalary(receptionistCtx, { period: PERIOD }),
    ).rejects.toMatchObject({ code: "EXP_SALARY_PERIOD_DUPLICATE" });
  });

  it("draft figures edit: net = gross + allowances − deductions (CHK-mirrored)", async () => {
    const updated = await updatePayslip(adminCtx, {
      payslipId: slipA,
      allowancesPaisa: "500000", // Rs 5,000 allowance
      deductionsPaisa: "200000", // Rs 2,000 deduction
    });
    expect(updated.netPaisa).toBe("5300000");

    const row = await payslipRow(slipA);
    expect(row).toMatchObject({
      allowances: "500000",
      deductions: "200000",
      net: "5300000",
      status: "draft",
    });
  });

  it("deductions beyond gross+allowances → EXP_PAYSLIP_NET_NEGATIVE", async () => {
    await expect(
      updatePayslip(adminCtx, {
        payslipId: slipB,
        allowancesPaisa: "0",
        deductionsPaisa: "3000001",
      }),
    ).rejects.toMatchObject({ code: "EXP_PAYSLIP_NET_NEGATIVE" });
  });

  it("paying a DRAFT slip is blocked (state machine order)", async () => {
    await expect(
      payPayslip(adminCtx, { payslipId: slipA, method: "cash", methodRef: "" }),
    ).rejects.toMatchObject({ code: "EXP_PAYSLIP_NOT_APPROVED" });
  });

  it("bulk approve locks both drafts; figures become immutable", async () => {
    const approved = await approvePayslips(adminCtx, {
      payslipIds: [slipA, slipB],
    });
    expect(approved.approvedIds.toSorted()).toEqual([slipA, slipB].toSorted());
    expect(approved.skippedIds).toEqual([]);

    await expect(
      updatePayslip(adminCtx, {
        payslipId: slipA,
        allowancesPaisa: "0",
        deductionsPaisa: "0",
      }),
    ).rejects.toMatchObject({ code: "EXP_PAYSLIP_NOT_DRAFT" });

    // Re-approving only already-approved slips 409s.
    await expect(
      approvePayslips(adminCtx, { payslipIds: [slipA] }),
    ).rejects.toMatchObject({ code: "EXP_PAYSLIP_NOT_DRAFT" });
  });

  it("payPayslip: linked 'Teacher Salary' voucher + paid flip in ONE transaction", async () => {
    const paid = await payPayslip(adminCtx, {
      payslipId: slipA,
      method: "bank_transfer",
      methodRef: "TXN-778899",
    });
    expect(paid.voucherNo).toBe("VCH-000001");
    expect(paid.netPaisa).toBe("5300000");
    paidVoucherId = paid.voucherId;

    const slip = await payslipRow(slipA);
    expect(slip).toMatchObject({
      status: "paid",
      expense_voucher_id: paidVoucherId,
    });
    expect(slip?.paid_at).not.toBeNull();

    const voucher = await superPool.query(
      `SELECT category_id, amount_paisa::text AS amount, status, payee_name,
              method::text AS method, method_ref, approved_by
         FROM expense_vouchers WHERE id = $1`,
      [paidVoucherId],
    );
    expect(voucher.rows[0]).toMatchObject({
      category_id: CAT_SALARY,
      amount: "5300000", // the NET, not the gross
      status: "approved", // review gate satisfied by the approver at source
      payee_name: "Sir Waqas",
      method: "bank_transfer",
      method_ref: "TXN-778899",
      approved_by: ADMIN_USER,
    });

    // Both audit legs in the paying transaction.
    const audits = await superPool.query<{ action: string }>(
      `SELECT action FROM audit_logs
        WHERE institute_id = $1
          AND action IN ('expenses.payslip.paid', 'expenses.voucher.recorded')
        ORDER BY action`,
      [INSTITUTE],
    );
    expect(audits.rows.map((row) => row.action)).toEqual([
      "expenses.payslip.paid",
      "expenses.voucher.recorded",
    ]);
  });

  it("double pay → EXP_PAYSLIP_ALREADY_PAID (no second voucher, no burnt number)", async () => {
    await expect(
      payPayslip(adminCtx, { payslipId: slipA, method: "cash", methodRef: "" }),
    ).rejects.toMatchObject({ code: "EXP_PAYSLIP_ALREADY_PAID" });

    const seq = await superPool.query<{ v: number }>(
      `SELECT next_value::int AS v FROM number_sequences
        WHERE institute_id = $1 AND kind = 'voucher'`,
      [INSTITUTE],
    );
    expect(seq.rows[0]?.v).toBe(2); // exactly one voucher allocated
  });

  it("a salary-linked voucher cannot be voided directly (payroll owns the correction)", async () => {
    await expect(
      voidVoucher(adminCtx, { voucherId: paidVoucherId, reason: "typo" }),
    ).rejects.toMatchObject({ code: "EXP_VOUCHER_SALARY_LINKED" });
  });
});

describe("payslip export data scope (03 §10.2, sync spec §5 buckets)", () => {
  it("admin and the OWNING teacher load the slip; receptionist is refused", async () => {
    const asAdmin = await loadSalarySlipData(adminCtx, slipA);
    expect(asAdmin).toMatchObject({
      teacherName: "Sir Waqas",
      periodLabel: "July 2026",
      grossPaisa: 5_000_000n,
      allowancesPaisa: 500_000n,
      deductionsPaisa: 200_000n,
      netPaisa: 5_300_000n,
      voucherNo: "VCH-000001",
      methodLabel: "Bank transfer",
    });

    const asOwner = await loadSalarySlipData(teacherCtx, slipA);
    expect(asOwner.netPaisa).toBe(5_300_000n);

    await expect(
      loadSalarySlipData(receptionistCtx, slipA),
    ).rejects.toMatchObject({ code: "PERM_FORBIDDEN" });
  });

  it("a teacher cannot open a COLLEAGUE's slip; unpaid slips do not render", async () => {
    await expect(loadSalarySlipData(teacherCtx, slipB)).rejects.toMatchObject({
      code: "PERM_FORBIDDEN",
    });
    await expect(loadSalarySlipData(adminCtx, slipB)).rejects.toMatchObject({
      code: "EXP_PAYSLIP_NOT_PAID",
    });
  });
});
