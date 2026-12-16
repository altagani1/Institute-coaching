import "server-only";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { hasPermission, type Permission } from "@/lib/permissions";
import { paisaToJSON } from "@/lib/money";
import {
  approveVoucherSchema,
  voidVoucherSchema,
  type ApproveVoucherInput,
  type VoidVoucherInput,
} from "@/features/expenses/schemas";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit/write-audit";
import { allocateRowVersion, syncUpdateStamp } from "@/server/services/sync/stamp";

/**
 * Voucher review services (08 §2.2, 02 §7.2) — the ONLINE-ONLY intents over
 * the in-row columns. Vouchers themselves are created exclusively by the
 * `expenses.createVoucher` outbox mutation; nothing here inserts one.
 *
 * - `approveVoucher` — the REVIEW gate, not a spend gate (the cash left
 *   regardless): `recorded → approved`, stamping `approved_by`/`approved_at`.
 *   Returns same-day/same-amount/same-category sibling vouchers as a
 *   duplicate WARNING (08 §2.3's stated mitigation for double offline entry —
 *   expenses have no held state).
 * - `voidVoucher` — in-row void columns, deliberately NOT a voids table
 *   (02 §7.2): voucher number retained (gapless book shows a VOID entry),
 *   audit_logs is the trail. Salary-linked vouchers cannot be voided directly
 *   (the payslip would silently claim paid against dead money) — the payroll
 *   flow owns that correction.
 *
 * Both writes stamp fresh `row_version`s (stamp.ts contract) so offline
 * mirrors converge on the next pull.
 */

export function requireExpensePermission(
  ctx: TenantContext,
  permission: Permission,
): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

interface VoucherRowForReview {
  id: string;
  status: string;
  voucherNo: string | null;
  amountPaisa: bigint;
  categoryId: string;
  expenseDate: Date;
}

async function loadVoucher(
  tx: TenantTransaction,
  voucherId: string,
): Promise<VoucherRowForReview> {
  const voucher = await tx.expenseVoucher.findFirst({
    where: { id: voucherId },
    select: {
      id: true,
      status: true,
      voucherNo: true,
      amountPaisa: true,
      categoryId: true,
      expenseDate: true,
    },
  });
  if (voucher === null) {
    throw notFoundError("EXP_VOUCHER_NOT_FOUND", "Voucher not found.");
  }
  return voucher;
}

/* -------------------------------------------------------------------------- *
 * approveVoucher
 * -------------------------------------------------------------------------- */

export interface ApprovedVoucher {
  voucherId: string;
  /** Non-voided siblings with the same (category, amount, expense_date) —
   * the 08 §2.3 duplicate-entry warning; approval is NOT blocked. */
  possibleDuplicateIds: string[];
}

export async function approveVoucher(
  ctx: TenantContext,
  input: ApproveVoucherInput,
): Promise<ApprovedVoucher> {
  requireExpensePermission(ctx, "expenses:approve");
  const { voucherId } = approveVoucherSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const voucher = await loadVoucher(tx, voucherId);
    if (voucher.status === "voided") {
      throw new AppError(
        "EXP_VOUCHER_ALREADY_VOIDED",
        "A voided voucher cannot be approved.",
        409,
      );
    }
    if (voucher.status === "approved") {
      throw new AppError(
        "EXP_VOUCHER_ALREADY_APPROVED",
        "This voucher has already been approved.",
        409,
      );
    }

    const duplicates = await tx.expenseVoucher.findMany({
      where: {
        id: { not: voucherId },
        categoryId: voucher.categoryId,
        amountPaisa: voucher.amountPaisa,
        expenseDate: voucher.expenseDate,
        status: { not: "voided" },
      },
      select: { id: true },
    });

    const now = new Date();
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.expenseVoucher.updateMany({
      where: { id: voucherId },
      data: {
        status: "approved",
        approvedBy: ctx.userId,
        approvedAt: now,
        ...syncUpdateStamp({
          rowVersion,
          hlc: serverHlc(now),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "expenses.voucher.approved",
      entityType: "expense_voucher",
      entityId: voucherId,
      before: { status: voucher.status },
      after: {
        status: "approved",
        voucher_no: voucher.voucherNo,
        possible_duplicates: duplicates.length,
      },
    });

    return {
      voucherId,
      possibleDuplicateIds: duplicates.map((row) => row.id),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * voidVoucher
 * -------------------------------------------------------------------------- */

export interface VoidedVoucher {
  voucherId: string;
  voucherNo: string | null;
}

export async function voidVoucher(
  ctx: TenantContext,
  input: VoidVoucherInput,
): Promise<VoidedVoucher> {
  requireExpensePermission(ctx, "expenses:approve");
  const { voucherId, reason } = voidVoucherSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const voucher = await loadVoucher(tx, voucherId);
    if (voucher.status === "voided") {
      throw new AppError(
        "EXP_VOUCHER_ALREADY_VOIDED",
        "This voucher has already been voided.",
        409,
      );
    }

    const linkedPayslip = await tx.salaryPayslip.findFirst({
      where: { expenseVoucherId: voucherId },
      select: { id: true },
    });
    if (linkedPayslip !== null) {
      throw new AppError(
        "EXP_VOUCHER_SALARY_LINKED",
        "This voucher pays a salary payslip — correct it from the Salaries " +
          "screen so the payslip and the cash book stay consistent.",
        409,
        { details: { payslipId: linkedPayslip.id } },
      );
    }

    const now = new Date();
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.expenseVoucher.updateMany({
      where: { id: voucherId },
      data: {
        status: "voided",
        voidedAt: now,
        voidedBy: ctx.userId,
        voidReason: reason,
        ...syncUpdateStamp({
          rowVersion,
          hlc: serverHlc(now),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "expenses.voucher.voided",
      entityType: "expense_voucher",
      entityId: voucherId,
      before: {
        status: voucher.status,
        amount_paisa: paisaToJSON(voucher.amountPaisa),
      },
      after: {
        status: "voided",
        voucher_no: voucher.voucherNo, // number retained — VOID entry in the book
        reason,
      },
    });

    return { voucherId, voucherNo: voucher.voucherNo };
  });
}
