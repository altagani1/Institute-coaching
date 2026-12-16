import "server-only";

import type { Prisma } from "@prisma/client";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { paisaFromJSON, paisaToJSON } from "@/lib/money";
import { monthRange, todayInZone, type CivilDate } from "@/lib/dates";
import {
  approvePayslipsSchema,
  computeNetPaisa,
  formatPeriod,
  PAYMENT_METHOD_LABEL,
  payPayslipSchema,
  periodStartCivil,
  processSalarySchema,
  TEACHER_SALARY_CATEGORY_NAME,
  updatePayslipSchema,
  type ApprovePayslipsInput,
  type PayPayslipInput,
  type PeriodKey,
  type ProcessSalaryInput,
  type UpdatePayslipInput,
} from "@/features/expenses/schemas";
import { effectiveSalaryPaisa } from "@/features/teachers/schemas";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit/write-audit";
import { requireExpensePermission } from "@/server/services/expenses/vouchers.service";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import {
  allocateRowVersion,
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Payroll (08 §2.2 — owned end-to-end by expenses; 07 §4.1 owns only the
 * salary TERMS). SA-driven, deliberately NOT a cron: paying salaries is a
 * human decision.
 *
 * State machine `draft → approved → paid`:
 * - `processTeacherSalary` drafts one `salary_payslips` row per active
 *   teacher from `monthly_salary_paisa` + `teacher_salary_revisions` as of
 *   the period's month end; `uq_salary_payslips_teacher_id_period` →
 *   `EXP_SALARY_PERIOD_DUPLICATE` when the period is already fully drafted
 *   (teachers hired after a draft run still get slips on re-process).
 * - allowances/deductions are edited on DRAFT slips only;
 *   `net = gross + allowances − deductions` (DB CHK) and never negative.
 * - `approvePayslip` locks the figures (review gate).
 * - `payPayslip` creates the linked expense voucher (system category
 *   "Teacher Salary", `expense_voucher_id`) IN THE SAME TRANSACTION and sets
 *   `status='paid'`/`paid_at`. The voucher is born `approved` — the payer
 *   holds `expenses:approve`, so the review gate is satisfied at source.
 *
 * Payslips are category R (teacher pulls own slips); every write stamps a
 * fresh `row_version`. The slip PDF renders ON DEMAND via
 * `GET /api/v1/exports/salary-slips/{payslipId}` (03 §10.2) — `pdf_file_id`
 * stays NULL until a storage-archival stage lands (documented deviation from
 * 08 §2.2's render-at-pay, keyed by payslip id per the ruled contract).
 */

const civilToDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

async function instituteToday(
  tx: TenantTransaction,
  instituteId: string,
): Promise<CivilDate> {
  const settings = await tx.instituteSettings.findFirst({
    where: { instituteId },
    select: { timezone: true },
  });
  return todayInZone(settings?.timezone ?? "Asia/Karachi");
}

/* -------------------------------------------------------------------------- *
 * processTeacherSalary
 * -------------------------------------------------------------------------- */

export interface ProcessedSalaryPeriod {
  period: PeriodKey;
  payslipsCreated: number;
  activeTeachers: number;
}

export async function processTeacherSalary(
  ctx: TenantContext,
  input: ProcessSalaryInput,
): Promise<ProcessedSalaryPeriod> {
  requireExpensePermission(ctx, "expenses:create");
  requireExpensePermission(ctx, "teachers:read");
  const { period } = processSalarySchema.parse(input);
  const periodDate = civilToDbDate(periodStartCivil(period));
  const { end: periodEnd } = monthRange(periodStartCivil(period));

  return withTenantTransaction(ctx, async (tx) => {
    const teachers = await tx.teacher.findMany({
      where: { employmentStatus: "active" },
      select: { id: true, fullName: true, monthlySalaryPaisa: true },
    });
    if (teachers.length === 0) {
      throw new AppError(
        "EXP_NO_ACTIVE_TEACHERS",
        "There are no active teachers to process salaries for.",
        409,
      );
    }

    const existing = await tx.salaryPayslip.findMany({
      where: { period: periodDate },
      select: { teacherId: true },
    });
    const alreadyDrafted = new Set(existing.map((row) => row.teacherId));
    const missing = teachers.filter((t) => !alreadyDrafted.has(t.id));
    if (missing.length === 0) {
      throw new AppError(
        "EXP_SALARY_PERIOD_DUPLICATE",
        `Salaries for ${formatPeriod(period)} have already been processed.`,
        409,
      );
    }

    // Salary as of the period (07 §4.3 terms): the revision effective by the
    // period's month end, falling back to the teacher row's current salary.
    const revisions = await tx.teacherSalaryRevision.findMany({
      where: { teacherId: { in: missing.map((t) => t.id) } },
      select: { teacherId: true, effectiveFrom: true, monthlySalaryPaisa: true },
    });
    const revisionsByTeacher = new Map<
      string,
      { effective_from: string; monthly_salary_paisa: string }[]
    >();
    for (const revision of revisions) {
      const list = revisionsByTeacher.get(revision.teacherId) ?? [];
      list.push({
        effective_from: revision.effectiveFrom.toISOString().slice(0, 10),
        monthly_salary_paisa: paisaToJSON(revision.monthlySalaryPaisa),
      });
      revisionsByTeacher.set(revision.teacherId, list);
    }

    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      missing.length,
    );
    const hlc = serverHlc();

    for (const [index, teacher] of missing.entries()) {
      const gross = effectiveSalaryPaisa(
        revisionsByTeacher.get(teacher.id) ?? [],
        teacher.monthlySalaryPaisa,
        periodEnd,
      );
      const payslipId = newId();
      const rowVersion = rowVersions[index];
      if (rowVersion === undefined) {
        throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
      }
      await tx.salaryPayslip.create({
        data: {
          id: payslipId,
          instituteId: ctx.instituteId,
          teacherId: teacher.id,
          period: periodDate,
          grossPaisa: gross,
          allowancesPaisa: 0n,
          deductionsPaisa: 0n,
          netPaisa: gross,
          status: "draft",
          ...syncCreateStamp({ rowVersion, hlc, actor: ctx.userId }),
        } as Prisma.SalaryPayslipUncheckedCreateInput,
      });
      await writeAudit(tx, ctx, {
        action: "expenses.payslip.drafted",
        entityType: "salary_payslip",
        entityId: payslipId,
        after: {
          teacher_id: teacher.id,
          teacher: teacher.fullName,
          period,
          gross_paisa: paisaToJSON(gross),
        },
      });
    }

    return {
      period,
      payslipsCreated: missing.length,
      activeTeachers: teachers.length,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * updatePayslip (draft-only allowances/deductions)
 * -------------------------------------------------------------------------- */

export interface UpdatedPayslip {
  payslipId: string;
  netPaisa: string;
}

export async function updatePayslip(
  ctx: TenantContext,
  input: UpdatePayslipInput,
): Promise<UpdatedPayslip> {
  requireExpensePermission(ctx, "expenses:update");
  const data = updatePayslipSchema.parse(input);
  const allowances = paisaFromJSON(data.allowancesPaisa);
  const deductions = paisaFromJSON(data.deductionsPaisa);

  return withTenantTransaction(ctx, async (tx) => {
    const payslip = await tx.salaryPayslip.findFirst({
      where: { id: data.payslipId },
      select: {
        status: true,
        grossPaisa: true,
        allowancesPaisa: true,
        deductionsPaisa: true,
      },
    });
    if (payslip === null) {
      throw notFoundError("EXP_PAYSLIP_NOT_FOUND", "Payslip not found.");
    }
    if (payslip.status !== "draft") {
      throw new AppError(
        "EXP_PAYSLIP_NOT_DRAFT",
        "Approved and paid payslips are locked — figures cannot change.",
        409,
      );
    }
    const net = computeNetPaisa(payslip.grossPaisa, allowances, deductions);
    if (net < 0n) {
      throw new AppError(
        "EXP_PAYSLIP_NET_NEGATIVE",
        "Deductions cannot exceed gross plus allowances.",
        400,
      );
    }

    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.salaryPayslip.updateMany({
      where: { id: data.payslipId },
      data: {
        allowancesPaisa: allowances,
        deductionsPaisa: deductions,
        netPaisa: net,
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "expenses.payslip.updated",
      entityType: "salary_payslip",
      entityId: data.payslipId,
      before: {
        allowances_paisa: paisaToJSON(payslip.allowancesPaisa),
        deductions_paisa: paisaToJSON(payslip.deductionsPaisa),
      },
      after: {
        allowances_paisa: data.allowancesPaisa,
        deductions_paisa: data.deductionsPaisa,
        net_paisa: paisaToJSON(net),
      },
    });
    return { payslipId: data.payslipId, netPaisa: paisaToJSON(net) };
  });
}

/* -------------------------------------------------------------------------- *
 * approvePayslips (single or bulk — locks the figures)
 * -------------------------------------------------------------------------- */

export interface ApprovedPayslips {
  approvedIds: string[];
  /** Ids that were not in `draft` (already approved/paid) — skipped. */
  skippedIds: string[];
}

export async function approvePayslips(
  ctx: TenantContext,
  input: ApprovePayslipsInput,
): Promise<ApprovedPayslips> {
  requireExpensePermission(ctx, "expenses:approve");
  const { payslipIds } = approvePayslipsSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const rows = await tx.salaryPayslip.findMany({
      where: { id: { in: [...payslipIds] } },
      select: { id: true, status: true },
    });
    if (rows.length !== payslipIds.length) {
      throw notFoundError("EXP_PAYSLIP_NOT_FOUND", "A payslip no longer exists.");
    }
    const drafts = rows.filter((row) => row.status === "draft");
    const skipped = rows.filter((row) => row.status !== "draft");
    if (drafts.length === 0) {
      throw new AppError(
        "EXP_PAYSLIP_NOT_DRAFT",
        "None of the selected payslips are drafts.",
        409,
      );
    }

    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      drafts.length,
    );
    const hlc = serverHlc();
    for (const [index, draft] of drafts.entries()) {
      const rowVersion = rowVersions[index];
      if (rowVersion === undefined) {
        throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
      }
      await tx.salaryPayslip.updateMany({
        where: { id: draft.id },
        data: {
          status: "approved",
          ...syncUpdateStamp({ rowVersion, hlc, actor: ctx.userId }),
        },
      });
      await writeAudit(tx, ctx, {
        action: "expenses.payslip.approved",
        entityType: "salary_payslip",
        entityId: draft.id,
        before: { status: "draft" },
        after: { status: "approved" },
      });
    }

    return {
      approvedIds: drafts.map((row) => row.id),
      skippedIds: skipped.map((row) => row.id),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * payPayslip — the money leg (voucher + paid flip, one transaction)
 * -------------------------------------------------------------------------- */

export interface PaidPayslip {
  payslipId: string;
  voucherId: string;
  voucherNo: string;
  netPaisa: string;
}

export async function payPayslip(
  ctx: TenantContext,
  input: PayPayslipInput,
): Promise<PaidPayslip> {
  requireExpensePermission(ctx, "expenses:approve");
  const data = payPayslipSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const payslip = await tx.salaryPayslip.findFirst({
      where: { id: data.payslipId },
      select: {
        status: true,
        period: true,
        netPaisa: true,
        teacher: { select: { id: true, fullName: true } },
      },
    });
    if (payslip === null) {
      throw notFoundError("EXP_PAYSLIP_NOT_FOUND", "Payslip not found.");
    }
    if (payslip.status === "paid") {
      throw new AppError(
        "EXP_PAYSLIP_ALREADY_PAID",
        "This payslip has already been paid.",
        409,
      );
    }
    if (payslip.status !== "approved") {
      throw new AppError(
        "EXP_PAYSLIP_NOT_APPROVED",
        "Approve the payslip before paying it.",
        409,
      );
    }
    if (payslip.netPaisa <= 0n) {
      throw new AppError(
        "EXP_AMOUNT_INVALID",
        "A zero-net payslip cannot create a cash voucher — adjust the " +
          "figures or record the outcome manually.",
        409,
      );
    }

    const category = await tx.expenseCategory.findFirst({
      where: { name: TEACHER_SALARY_CATEGORY_NAME, isSystem: true },
      select: { id: true },
    });
    if (category === null) {
      throw new AppError(
        "EXP_CATEGORY_NOT_FOUND",
        `System category '${TEACHER_SALARY_CATEGORY_NAME}' is missing — ` +
          "provisioning must seed it (02 §17.2).",
        500,
      );
    }

    const period = payslip.period.toISOString().slice(0, 7);
    const now = new Date();
    const hlc = serverHlc(now);
    const today = await instituteToday(tx, ctx.instituteId);

    const voucherId = newId();
    const voucherNo = await allocateBusinessNumber(tx, ctx.instituteId, "voucher");
    const [voucherRowVersion, payslipRowVersion] = await allocateRowVersions(
      tx,
      ctx.instituteId,
      2,
    );
    if (voucherRowVersion === undefined || payslipRowVersion === undefined) {
      throw new AppError("INT_SYNC_COUNTER_MISSING", "row_version underflow.", 500);
    }

    await tx.expenseVoucher.create({
      data: {
        id: voucherId,
        categoryId: category.id,
        voucherNo,
        amountPaisa: payslip.netPaisa,
        expenseDate: civilToDbDate(today),
        payeeName: payslip.teacher.fullName,
        method: data.method,
        methodRef: data.methodRef === "" ? null : data.methodRef,
        description: `Salary ${period} — ${payslip.teacher.fullName}`,
        // Born approved: the payer holds expenses:approve, so the review
        // gate (02 §7.2) is satisfied at source — no second approval queue.
        status: "approved",
        approvedBy: ctx.userId,
        approvedAt: now,
        ...syncCreateStamp({ rowVersion: voucherRowVersion, hlc, actor: ctx.userId }),
      } as Prisma.ExpenseVoucherUncheckedCreateInput,
    });

    await tx.salaryPayslip.updateMany({
      where: { id: data.payslipId },
      data: {
        status: "paid",
        paidAt: now,
        expenseVoucherId: voucherId,
        ...syncUpdateStamp({ rowVersion: payslipRowVersion, hlc, actor: ctx.userId }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "expenses.payslip.paid",
      entityType: "salary_payslip",
      entityId: data.payslipId,
      before: { status: "approved" },
      after: {
        status: "paid",
        voucher_id: voucherId,
        voucher_no: voucherNo,
        net_paisa: paisaToJSON(payslip.netPaisa),
        period,
      },
    });
    await writeAudit(tx, ctx, {
      action: "expenses.voucher.recorded",
      entityType: "expense_voucher",
      entityId: voucherId,
      after: {
        voucher_no: voucherNo,
        category: TEACHER_SALARY_CATEGORY_NAME,
        amount_paisa: paisaToJSON(payslip.netPaisa),
        payslip_id: data.payslipId,
      },
    });

    return {
      payslipId: data.payslipId,
      voucherId,
      voucherNo,
      netPaisa: paisaToJSON(payslip.netPaisa),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * loadSalarySlipData — the export route's read (03 §10.2)
 * -------------------------------------------------------------------------- */

export interface SalarySlipData {
  instituteName: string;
  timeZone: string;
  teacherName: string;
  employeeNo: string | null;
  periodLabel: string;
  grossPaisa: bigint;
  allowancesPaisa: bigint;
  deductionsPaisa: bigint;
  netPaisa: bigint;
  paidAt: Date;
  voucherNo: string | null;
  methodLabel: string;
}

/**
 * Template-ready payslip data for `GET /api/v1/exports/salary-slips/{id}`.
 * Data scope on top of the route's `teachers:read` gate: admin, or the
 * OWNING teacher (payslip.teacher.user_id = caller) — receptionists hold
 * `teachers:read` but salaries are outside their scope (sync spec §5
 * buckets: "no salaries"). Only PAID slips render — the slip is the receipt
 * of money that left the till (08 §2.2).
 */
export async function loadSalarySlipData(
  ctx: TenantContext,
  payslipId: string,
): Promise<SalarySlipData> {
  return withTenantTransaction(ctx, async (tx) => {
    const payslip = await tx.salaryPayslip.findFirst({
      where: { id: payslipId },
      select: {
        status: true,
        period: true,
        grossPaisa: true,
        allowancesPaisa: true,
        deductionsPaisa: true,
        netPaisa: true,
        paidAt: true,
        teacher: { select: { fullName: true, employeeNo: true, userId: true } },
        expenseVoucher: { select: { voucherNo: true, method: true } },
      },
    });
    if (payslip === null) {
      throw notFoundError("EXP_PAYSLIP_NOT_FOUND", "Payslip not found.");
    }
    const isOwner =
      ctx.role === "teacher" && payslip.teacher.userId === ctx.userId;
    if (ctx.role !== "admin" && !isOwner) {
      throw new AppError(
        "PERM_FORBIDDEN",
        "Only admins and the teacher can open a payslip.",
        403,
      );
    }
    if (payslip.status !== "paid" || payslip.paidAt === null) {
      throw new AppError(
        "EXP_PAYSLIP_NOT_PAID",
        "The slip becomes available once the salary is paid.",
        409,
      );
    }

    const institute = await tx.institute.findFirst({
      where: { id: ctx.instituteId },
      select: { name: true, settings: { select: { timezone: true } } },
    });
    const method = payslip.expenseVoucher?.method;

    return {
      instituteName: institute?.name ?? "Institute",
      timeZone: institute?.settings?.timezone ?? "Asia/Karachi",
      teacherName: payslip.teacher.fullName,
      employeeNo: payslip.teacher.employeeNo,
      periodLabel: formatPeriod(payslip.period.toISOString().slice(0, 7)),
      grossPaisa: payslip.grossPaisa,
      allowancesPaisa: payslip.allowancesPaisa,
      deductionsPaisa: payslip.deductionsPaisa,
      netPaisa: payslip.netPaisa,
      paidAt: payslip.paidAt,
      voucherNo: payslip.expenseVoucher?.voucherNo ?? null,
      methodLabel: method === undefined ? "—" : PAYMENT_METHOD_LABEL[method],
    };
  });
}
