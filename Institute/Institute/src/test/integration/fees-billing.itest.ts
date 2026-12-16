import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import type { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  assertPeriodOpen,
  generateMonthlyDuesForInstitute,
} from "@/server/services/fees/billing";
import {
  cancelInvoice,
  createAdHocInvoice,
} from "@/server/services/fees/billing-invoices";
import {
  applyLateFeesForInstitute,
  waiveFine,
} from "@/server/services/fees/billing-late-fees";
import {
  closeFinancePeriodForInstitute,
  reopenPeriod,
} from "@/server/services/fees/billing-periods";
import {
  applyDiscount,
  createFeeStructure,
  resolveStructureFor,
  updateFeeStructure,
} from "@/server/services/fees/billing-structures";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * BILLING ENGINE end-to-end against real Postgres + RLS (08 §1.2–§1.10,
 * §2.2) — the money-critical properties:
 *
 * - effective-dated structure repricing + resolution (08 §1.2/§1.3);
 * - dues generation: exact composed amounts (proration 'half' + 25%
 *   discount), advance-credit auto-allocation oldest-first (02 §6.6), and
 *   IDEMPOTENCY (run twice -> one invoice set, uq_fee_invoices_student_period);
 * - late fees: one application per (invoice, rule, day); `fixed` once ever;
 * - monthly close: BLOCKED by an unresolved held payment (sync §6 G1) and an
 *   unapproved voucher, then succeeds after resolution with an exact
 *   monthly_finance_summaries snapshot; closed-period write guard; reopen is
 *   latest-only, admin-only.
 *
 * Tests are ORDER-DEPENDENT (the billed June ledger is the running fixture).
 */

const INSTITUTE = "0197f100-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197f100-0000-7000-8000-0000000000e1";
const RECEPTIONIST_USER = "0197f100-0000-7000-8000-0000000000e2";

const SESSION = "0197f100-0000-7000-8000-0000000000a1";
const BATCH = "0197f100-0000-7000-8000-0000000000b1";
const CLS9 = "0197f100-0000-7000-8000-0000000000c1";
const SEC_A = "0197f100-0000-7000-8000-0000000000d1";

const STUDENT_A = "0197f100-0000-7000-8000-0000000000f1"; // enrolled Jan 10
const STUDENT_B = "0197f100-0000-7000-8000-0000000000f2"; // enrolled Jun 20 (prorated)
const ENR_A = "0197f100-0000-7000-8000-0000000000a7";
const ENR_B = "0197f100-0000-7000-8000-0000000000b7";

const PAYMENT_CONFIRMED = "0197f100-0000-7000-8000-0000000000c8"; // Rs 1,000 advance
const PAYMENT_HELD = "0197f100-0000-7000-8000-0000000000c9"; // blocks the close
const EXP_CATEGORY = "0197f100-0000-7000-8000-0000000000ca";
const VOUCHER = "0197f100-0000-7000-8000-0000000000cb"; // recorded -> blocks close

const RULE_FIXED = "0197f100-0000-7000-8000-0000000000cc";

const FIX_HLC = "0000000000000-0000-FIX";
const JUNE = asCivilDate("2026-06-01");

const adminCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_billing_admin",
};
const receptionistCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: RECEPTIONIST_USER,
  role: "receptionist",
  requestId: "req_billing_reception",
};

let superPool: Pool;

// Running fixture state.
let class9V1 = "";
let class9V2 = "";
let invoiceA = "";
let invoiceB = "";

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

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Billing Institute', 'billing-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 1000, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone, billing_day, fee_due_day,
                                     proration, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Asia/Karachi', 1, 10, 'half', $3, $3, 1, 1, $4)`,
    [newId(), INSTITUTE, now, FIX_HLC],
  );
  for (const [id, role, email] of [
    [ADMIN_USER, "admin", "admin@billing.itest"],
    [RECEPTIONIST_USER, "receptionist", "reception@billing.itest"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $3, $5, $5, 1)`,
      [id, INSTITUTE, role, email, now],
    );
  }

  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date,
                                    is_current, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', true, $3, $3, 1, 2, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active', $4, $4, 1, 3, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO classes (id, institute_id, name, level_order, created_at,
                          updated_at, version, row_version, hlc)
     VALUES ($1, $2, '9th', 11, $3, $3, 1, 4, $4)`,
    [CLS9, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'A', 40, $4, $4, 1, 5, $5)`,
    [SEC_A, INSTITUTE, CLS9, now, FIX_HLC],
  );

  for (const [studentId, enrollmentId, name, enrolledOn, rv] of [
    [STUDENT_A, ENR_A, "Ayesha Khan", "2026-01-10", 6],
    [STUDENT_B, ENR_B, "Bilal Ahmed", "2026-06-20", 8],
  ] as const) {
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                             updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'female', $4, $4, 1, $5, $6)`,
      [studentId, INSTITUTE, name, now, rv, FIX_HLC],
    );
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id,
                                batch_id, status, enrolled_on, created_at, updated_at,
                                version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $8, 1, $9, $10)`,
      [enrollmentId, INSTITUTE, studentId, CLS9, SEC_A, BATCH, enrolledOn, now, rv + 1, FIX_HLC],
    );
  }

  // Business-number books (ADR-3; provisioning parity).
  await superPool.query(
    `INSERT INTO number_sequences (institute_id, kind, prefix, next_value, pad_width)
     VALUES ($1, 'invoice', 'INV-', 1, 6), ($1, 'receipt', 'RCP-', 2, 6)`,
    [INSTITUTE],
  );

  // Student A paid Rs 1,000 in advance on Jun 5 (confirmed + numbered).
  await superPool.query(
    `INSERT INTO fee_payments (id, institute_id, student_id, amount_paisa, method, status,
                               receipt_no, collected_at, recorded_at, created_at, updated_at,
                               version, row_version, hlc)
     VALUES ($1, $2, $3, 100000, 'cash', 'confirmed', 'RCP-000001',
             '2026-06-05T09:00:00Z', '2026-06-05T09:05:00Z', $4, $4, 1, 10, $5)`,
    [PAYMENT_CONFIRMED, INSTITUTE, STUDENT_A, now, FIX_HLC],
  );
  // A suspected cross-device duplicate: HELD, unnumbered, unallocated
  // (sync §6 G1) — created directly in DB (payments-core fixture seam).
  await superPool.query(
    `INSERT INTO fee_payments (id, institute_id, student_id, amount_paisa, method, status,
                               held_reason, collected_at, recorded_at, created_at, updated_at,
                               version, row_version, hlc)
     VALUES ($1, $2, $3, 50000, 'cash', 'held', 'FEE_POSSIBLE_DUPLICATE',
             '2026-06-15T09:00:00Z', '2026-06-15T09:05:00Z', $4, $4, 1, 11, $5)`,
    [PAYMENT_HELD, INSTITUTE, STUDENT_A, now, FIX_HLC],
  );

  // June expenses: one voucher still 'recorded' (blocks the close until approved).
  await superPool.query(
    `INSERT INTO expense_categories (id, institute_id, name, is_system, created_at,
                                     updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Utilities', true, $3, $3, 1, 12, $4)`,
    [EXP_CATEGORY, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO expense_vouchers (id, institute_id, category_id, amount_paisa, expense_date,
                                   method, status, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 30000, '2026-06-12', 'cash', 'recorded', $4, $4, 1, 13, $5)`,
    [VOUCHER, INSTITUTE, EXP_CATEGORY, now, FIX_HLC],
  );

  // Institute-default late-fee rule: fixed Rs 200 after 3 grace days.
  await superPool.query(
    `INSERT INTO late_fee_rules (id, institute_id, name, class_id, grace_days, kind,
                                 amount_paisa, is_active, created_at, updated_at,
                                 version, row_version, hlc)
     VALUES ($1, $2, 'Late fee', NULL, 3, 'fixed', 20000, true, $3, $3, 1, 14, $4)`,
    [RULE_FIXED, INSTITUTE, now, FIX_HLC],
  );
});

afterAll(async () => {
  await superPool.end();
});

/* -------------------------------------------------------------------------- *
 * 1. Structures: effective-dated repricing (08 §1.2)
 * -------------------------------------------------------------------------- */

describe("fee structures — effective-dated, online-only, admin-gated", () => {
  it("creates the institute default and the class structure", async () => {
    // Institute-wide default (rung d) — the class structure must shadow it.
    await createFeeStructure(adminCtx, {
      name: "Institute default",
      classId: null,
      batchId: null,
      effectiveFrom: "2026-01-01",
      items: [
        { itemType: "monthly", label: "Tuition", amountPaisa: "300000", recurrence: "monthly" },
      ],
    });

    const class9 = await createFeeStructure(adminCtx, {
      name: "Class 9 2026",
      classId: CLS9,
      batchId: BATCH,
      effectiveFrom: "2026-01-01",
      items: [
        { itemType: "monthly", label: "Tuition", amountPaisa: "400000", recurrence: "monthly" },
        { itemType: "admission", label: "Admission", amountPaisa: "100000", recurrence: "one_time" },
      ],
    });
    class9V1 = class9.structureId;
    expect(class9.itemIds).toHaveLength(2);
  });

  it("repricing = new row + superseded_by link; amounts never mutate", async () => {
    const repriced = await updateFeeStructure(adminCtx, {
      structureId: class9V1,
      effectiveFrom: "2026-06-01",
      items: [
        { itemType: "monthly", label: "Tuition", amountPaisa: "500000", recurrence: "monthly" },
        { itemType: "other", label: "Library", amountPaisa: "50000", recurrence: "monthly" },
        { itemType: "admission", label: "Admission", amountPaisa: "100000", recurrence: "one_time" },
      ],
    });
    class9V2 = repriced.structureId;
    expect(repriced.supersededStructureId).toBe(class9V1);

    const old = await superPool.query(
      `SELECT superseded_by, (SELECT amount_paisa::text FROM fee_structure_items
         WHERE fee_structure_id = $1 AND label = 'Tuition') AS tuition
       FROM fee_structures WHERE id = $1`,
      [class9V1],
    );
    expect(old.rows[0]).toMatchObject({ superseded_by: class9V2, tuition: "400000" });
  });

  it("scope + effective_from overlap rejects; receptionists are forbidden", async () => {
    const overlap = await expectAppError(
      createFeeStructure(adminCtx, {
        name: "Clash",
        classId: CLS9,
        batchId: BATCH,
        effectiveFrom: "2026-06-01",
        items: [
          { itemType: "monthly", label: "T", amountPaisa: "1", recurrence: "monthly" },
        ],
      }),
    );
    expect(overlap.code).toBe("FEE_STRUCTURE_OVERLAP");

    const forbidden = await expectAppError(
      createFeeStructure(receptionistCtx, {
        name: "Nope",
        classId: null,
        batchId: null,
        effectiveFrom: "2027-01-01",
        items: [
          { itemType: "monthly", label: "T", amountPaisa: "1", recurrence: "monthly" },
        ],
      }),
    );
    expect(forbidden.code).toBe("PERM_FORBIDDEN");
  });

  it("resolveStructureFor: effective dating + the assignment pin (08 §1.3)", async () => {
    await withTenantTransaction(adminCtx, async (tx) => {
      const enrollment = { id: ENR_A, classId: CLS9, batchId: BATCH };
      expect(await resolveStructureFor(tx, enrollment, asCivilDate("2026-05-01"))).toBe(
        class9V1,
      );
      expect(await resolveStructureFor(tx, enrollment, JUNE)).toBe(class9V2);
    });

    // Explicit student_fee_assignments pin beats effective dating.
    const assignmentId = newId();
    await superPool.query(
      `INSERT INTO student_fee_assignments (id, institute_id, enrollment_id, fee_structure_id,
                                            created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, now(), now(), 1, 20, $5)`,
      [assignmentId, INSTITUTE, ENR_A, class9V2, FIX_HLC],
    );
    await withTenantTransaction(adminCtx, async (tx) => {
      expect(
        await resolveStructureFor(
          tx,
          { id: ENR_A, classId: CLS9, batchId: BATCH },
          asCivilDate("2026-05-01"),
        ),
      ).toBe(class9V2);
    });
    await superPool.query(`DELETE FROM student_fee_assignments WHERE id = $1`, [
      assignmentId,
    ]);
  });

  it("discounts require fees:approve; admin grant lands with approver", async () => {
    const forbidden = await expectAppError(
      applyDiscount(receptionistCtx, {
        studentId: STUDENT_B,
        kind: "percent",
        percentBp: 2_500,
        appliesTo: null,
        reason: "sibling",
        effectiveFrom: "2026-01-01",
        effectiveTo: null,
      }),
    );
    expect(forbidden.code).toBe("PERM_FORBIDDEN");

    const granted = await applyDiscount(adminCtx, {
      studentId: STUDENT_B,
      kind: "percent",
      percentBp: 2_500,
      appliesTo: null,
      reason: "sibling",
      effectiveFrom: "2026-01-01",
      effectiveTo: null,
    });
    const row = await superPool.query(
      `SELECT approved_by, percent_bp FROM student_discounts WHERE id = $1`,
      [granted.discountId],
    );
    expect(row.rows[0]).toMatchObject({ approved_by: ADMIN_USER, percent_bp: 2500 });
  });
});

/* -------------------------------------------------------------------------- *
 * 2. Dues generation (08 §1.4): amounts, credit, idempotency
 * -------------------------------------------------------------------------- */

describe("generate-monthly-dues core", () => {
  it("bills every active enrollment with exact composed amounts", async () => {
    const stats = await generateMonthlyDuesForInstitute(
      INSTITUTE,
      JUNE,
      { feeDueDay: 10, proration: "half" },
      "req_dues_1",
    );
    expect(stats.invoicesCreated).toBe(2);
    expect(stats.noStructure).toBe(0);
    // A's Rs 1,000 advance auto-allocated to the new invoice (02 §6.6).
    expect(stats.creditAppliedPaisa).toBe("100000");

    const invoices = await superPool.query(
      `SELECT id, student_id, invoice_no, gross_paisa::text AS gross, discount_paisa::text AS discount,
              net_paisa::text AS net, paid_paisa::text AS paid, status, due_date::text AS due_date
       FROM fee_invoices WHERE institute_id = $1 AND period = '2026-06-01' ORDER BY student_id`,
      [INSTITUTE],
    );
    expect(invoices.rows).toHaveLength(2);
    const [rowA, rowB] = invoices.rows as {
      id: string;
      student_id: string;
      invoice_no: string;
      gross: string;
      discount: string;
      net: string;
      paid: string;
      status: string;
      due_date: string;
    }[];
    invoiceA = rowA?.id ?? "";
    invoiceB = rowB?.id ?? "";

    // A: full month from the REPRICED structure (v2), advance applied.
    expect(rowA).toMatchObject({
      student_id: STUDENT_A,
      gross: "550000",
      discount: "0",
      net: "550000",
      paid: "100000",
      status: "partially_paid",
      due_date: "2026-06-10",
    });
    // B: enrolled Jun 20 -> 'half' proration (275,000), then 25% discount
    // on the prorated base (68,750) -> net 206,250.
    expect(rowB).toMatchObject({
      student_id: STUDENT_B,
      gross: "275000",
      discount: "68750",
      net: "206250",
      paid: "0",
      status: "issued",
    });
    expect([rowA?.invoice_no, rowB?.invoice_no].sort()).toEqual([
      "INV-000001",
      "INV-000002",
    ]);

    // Line-level self-explanation: B carries the discount line w/ provenance.
    const lines = await superPool.query(
      `SELECT line_type, amount_paisa::text AS amount, discount_id
       FROM fee_invoice_items WHERE invoice_id = $1 ORDER BY line_type, amount_paisa DESC`,
      [invoiceB],
    );
    expect(lines.rows).toMatchObject([
      { line_type: "charge", amount: "250000" },
      { line_type: "charge", amount: "25000" },
      { line_type: "discount", amount: "68750" },
    ]);
    expect((lines.rows[2] as { discount_id: string | null }).discount_id).not.toBeNull();

    // Allocation: the CONFIRMED payment only — held money never allocates.
    const allocations = await superPool.query(
      `SELECT payment_id, invoice_id, amount_paisa::text AS amount
       FROM payment_allocations WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(allocations.rows).toEqual([
      { payment_id: PAYMENT_CONFIRMED, invoice_id: invoiceA, amount: "100000" },
    ]);

    // The billing period row auto-opened (08 §2.5).
    const period = await superPool.query(
      `SELECT status FROM finance_periods WHERE institute_id = $1 AND period = '2026-06-01'`,
      [INSTITUTE],
    );
    expect(period.rows[0]).toMatchObject({ status: "open" });
  });

  it("is idempotent: a second run creates nothing and allocates nothing", async () => {
    const rerun = await generateMonthlyDuesForInstitute(
      INSTITUTE,
      JUNE,
      { feeDueDay: 10, proration: "half" },
      "req_dues_2",
    );
    expect(rerun.invoicesCreated).toBe(0);
    expect(rerun.alreadyInvoiced).toBe(2);
    expect(rerun.creditAppliedPaisa).toBe("0");

    const counts = await superPool.query(
      `SELECT (SELECT count(*) FROM fee_invoices WHERE institute_id = $1 AND period = '2026-06-01')::int AS invoices,
              (SELECT count(*) FROM payment_allocations WHERE institute_id = $1)::int AS allocations,
              (SELECT next_value::text FROM number_sequences WHERE institute_id = $1 AND kind = 'invoice') AS next_invoice`,
      [INSTITUTE],
    );
    expect(counts.rows[0]).toMatchObject({
      invoices: 2,
      allocations: 1,
      next_invoice: "3", // no numbers burned by the no-op re-run (ADR-3)
    });
  });
});

/* -------------------------------------------------------------------------- *
 * 3. Late fees (08 §1.9): daily uniqueness, fixed-once-ever
 * -------------------------------------------------------------------------- */

describe("apply-late-fees core", () => {
  it("fines every overdue invoice once, with rule provenance", async () => {
    const run = await applyLateFeesForInstitute(
      INSTITUTE,
      asCivilDate("2026-06-20"),
      "req_late_1",
    );
    expect(run.finesApplied).toBe(2);
    expect(run.fineTotalPaisa).toBe("40000");

    const applications = await superPool.query(
      `SELECT invoice_id, rule_id, applied_on::text AS applied_on FROM late_fee_applications
       WHERE institute_id = $1 ORDER BY invoice_id`,
      [INSTITUTE],
    );
    expect(applications.rows).toHaveLength(2);
    expect(applications.rows).toMatchObject([
      { rule_id: RULE_FIXED, applied_on: "2026-06-20" },
      { rule_id: RULE_FIXED, applied_on: "2026-06-20" },
    ]);

    const invoiceRows = await superPool.query(
      `SELECT id, fine_paisa::text AS fine, net_paisa::text AS net FROM fee_invoices
       WHERE id = ANY($1::uuid[]) ORDER BY net_paisa DESC`,
      [[invoiceA, invoiceB]],
    );
    expect(invoiceRows.rows).toMatchObject([
      { id: invoiceA, fine: "20000", net: "570000" },
      { id: invoiceB, fine: "20000", net: "226250" },
    ]);
  });

  it("same-day re-run and later days apply nothing more (fixed = once ever)", async () => {
    const sameDay = await applyLateFeesForInstitute(
      INSTITUTE,
      asCivilDate("2026-06-20"),
      "req_late_2",
    );
    expect(sameDay.finesApplied).toBe(0);

    const nextDay = await applyLateFeesForInstitute(
      INSTITUTE,
      asCivilDate("2026-06-21"),
      "req_late_3",
    );
    expect(nextDay.finesApplied).toBe(0);

    const count = await superPool.query(
      `SELECT count(*)::int AS n FROM late_fee_applications WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(count.rows[0]).toMatchObject({ n: 2 });
  });
});

/* -------------------------------------------------------------------------- *
 * 4. Monthly close (08 §1.10/§2.2): held payments block, then success
 * -------------------------------------------------------------------------- */

describe("monthly close + reopen", () => {
  it("is BLOCKED by the unresolved held payment and the unapproved voucher", async () => {
    const blocked = await expectAppError(
      closeFinancePeriodForInstitute(INSTITUTE, JUNE, "Asia/Karachi", "req_close_1"),
    );
    expect(blocked.code).toBe("FEE_RECONCILIATION_FAILED");
    const details = blocked.details as {
      violations: { check: string; entityIds?: string[] }[];
    };
    const checks = details.violations.map((violation) => violation.check).sort();
    expect(checks).toEqual(["no_unapproved_vouchers", "no_unresolved_held_payments"]);
    expect(
      details.violations.find((v) => v.check === "no_unresolved_held_payments")
        ?.entityIds,
    ).toEqual([PAYMENT_HELD]);

    // Nothing was closed and no snapshot was written.
    const state = await superPool.query(
      `SELECT (SELECT status FROM finance_periods WHERE institute_id = $1 AND period = '2026-06-01') AS status,
              (SELECT count(*) FROM monthly_finance_summaries WHERE institute_id = $1)::int AS summaries`,
      [INSTITUTE],
    );
    expect(state.rows[0]).toMatchObject({ status: "open", summaries: 0 });
  });

  it("succeeds after resolution, with an exact summary snapshot", async () => {
    // Resolve the hold as a void-refund (never numbered — sync §6 G1) and
    // approve the voucher (review gate, 08 §2.2).
    await superPool.query(
      `UPDATE fee_payments SET status = 'voided', held_resolved_by = $2, held_resolved_at = now()
       WHERE id = $1`,
      [PAYMENT_HELD, ADMIN_USER],
    );
    await superPool.query(
      `UPDATE expense_vouchers SET status = 'approved', approved_by = $2, approved_at = now()
       WHERE id = $1`,
      [VOUCHER, ADMIN_USER],
    );

    const closed = await closeFinancePeriodForInstitute(
      INSTITUTE,
      JUNE,
      "Asia/Karachi",
      "req_close_2",
    );
    expect(closed.summary).toEqual({
      // 570,000 (A, incl. fine) + 226,250 (B) — both invoices OF June.
      feesBilledPaisa: "796250",
      // The one confirmed payment recorded in June.
      feesCollectedPaisa: "100000",
      // (570,000 - 100,000) + 226,250 open at close.
      feesOutstandingPaisa: "696250",
      expenseTotalPaisa: "30000",
      netPaisa: "70000",
    });

    const state = await superPool.query(
      `SELECT (SELECT status FROM finance_periods WHERE institute_id = $1 AND period = '2026-06-01') AS june,
              (SELECT status FROM finance_periods WHERE institute_id = $1 AND period = '2026-07-01') AS july,
              (SELECT expense_by_category ->> $2 FROM monthly_finance_summaries
                WHERE institute_id = $1 AND period = '2026-06-01') AS utilities`,
      [INSTITUTE, EXP_CATEGORY],
    );
    // Closing June auto-opens July; the snapshot itemizes by category.
    expect(state.rows[0]).toMatchObject({
      june: "closed",
      july: "open",
      utilities: "30000",
    });
  });

  it("rejects backdated money writes into the closed month", async () => {
    const error = await expectAppError(
      withTenantTransaction(adminCtx, (tx) =>
        assertPeriodOpen(tx, asCivilDate("2026-06-15"), "FEE_PERIOD_CLOSED"),
      ),
    );
    expect(error.code).toBe("FEE_PERIOD_CLOSED");
  });

  it("reopenPeriod: latest-only, admin-only, audited flip back to open", async () => {
    const forbidden = await expectAppError(
      reopenPeriod(receptionistCtx, { period: "2026-06-01" }),
    );
    expect(forbidden.code).toBe("PERM_FORBIDDEN");

    const notClosed = await expectAppError(
      reopenPeriod(adminCtx, { period: "2026-05-01" }),
    );
    expect(notClosed.code).toBe("FEE_PERIOD_NOT_CLOSED");

    const reopened = await reopenPeriod(adminCtx, { period: "2026-06-01" });
    expect(reopened.period).toBe("2026-06-01");
    const status = await superPool.query(
      `SELECT status, closed_by FROM finance_periods WHERE institute_id = $1 AND period = '2026-06-01'`,
      [INSTITUTE],
    );
    expect(status.rows[0]).toMatchObject({ status: "open", closed_by: null });
  });
});

/* -------------------------------------------------------------------------- *
 * 5. Manual invoice ops (08 §1.5) + fine waiver
 * -------------------------------------------------------------------------- */

describe("manual invoice ops", () => {
  let adHocInvoiceId = "";

  it("createAdHocInvoice: period NULL, number after checks, exact net", async () => {
    const issued = await createAdHocInvoice(adminCtx, {
      studentId: STUDENT_A,
      dueDate: "2026-07-31",
      lines: [{ label: "Board exam fee", amountPaisa: "150000", itemType: "exam" }],
    });
    adHocInvoiceId = issued.invoiceId;
    expect(issued).toMatchObject({ invoiceNo: "INV-000003", netPaisa: "150000" });

    const row = await superPool.query(
      `SELECT period, status, net_paisa::text AS net FROM fee_invoices WHERE id = $1`,
      [adHocInvoiceId],
    );
    expect(row.rows[0]).toMatchObject({ period: null, status: "issued", net: "150000" });
  });

  it("cancelInvoice: only while unallocated", async () => {
    const allocated = await expectAppError(
      cancelInvoice(adminCtx, { invoiceId: invoiceA, reason: "should fail" }),
    );
    expect(allocated.code).toBe("FEE_INVOICE_ALLOCATED");

    await cancelInvoice(adminCtx, {
      invoiceId: adHocInvoiceId,
      reason: "duplicate entry",
    });
    const row = await superPool.query(
      `SELECT status FROM fee_invoices WHERE id = $1`,
      [adHocInvoiceId],
    );
    expect(row.rows[0]).toMatchObject({ status: "cancelled" });
  });

  it("waiveFine: compensating discount line, bounded by fines (fees:approve)", async () => {
    const forbidden = await expectAppError(
      waiveFine(receptionistCtx, {
        invoiceId: invoiceB,
        amountPaisa: "20000",
        reason: "nope",
      }),
    );
    expect(forbidden.code).toBe("PERM_FORBIDDEN");

    const tooMuch = await expectAppError(
      waiveFine(adminCtx, {
        invoiceId: invoiceB,
        amountPaisa: "25000", // fines only reached 20,000
        reason: "over-waiver",
      }),
    );
    expect(tooMuch.code).toBe("FEE_WAIVER_EXCEEDS_FINE");

    const waived = await waiveFine(adminCtx, {
      invoiceId: invoiceB,
      amountPaisa: "20000",
      reason: "first offence",
    });
    expect(waived.netPaisa).toBe("206250"); // back to the pre-fine net

    const lines = await superPool.query(
      `SELECT count(*)::int AS n FROM fee_invoice_items
       WHERE invoice_id = $1 AND line_type = 'discount'`,
      [invoiceB],
    );
    expect(lines.rows[0]).toMatchObject({ n: 2 }); // sibling discount + waiver
  });
});
