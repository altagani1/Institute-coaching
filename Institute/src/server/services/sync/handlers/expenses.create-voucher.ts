import type { Prisma } from "@prisma/client";

import { AppError } from "@/lib/errors";
import { paisaFromJSON } from "@/lib/money";
import { toRowVersionString } from "@/lib/sync-protocol";
import {
  CreateVoucherArgsSchema,
  EXPENSES_CREATE_VOUCHER,
  EXPENSES_CREATE_VOUCHER_OP_SCHEMA,
} from "@/features/expenses/schemas";
import { writeAudit } from "@/server/services/audit/write-audit";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import {
  assertMasterPermission,
  parseMutationArgs,
} from "@/server/services/sync/handlers/master-shared";
import {
  registerRebaseHandler,
  type RebaseHandler,
} from "@/server/services/sync/handlers/registry";
import { allocateRowVersion, syncCreateStamp } from "@/server/services/sync/stamp";

/**
 * `expenses.createVoucher` — the ONLY create path for expense vouchers, even
 * online (03 §10.2 OB, sync-decision §4 category F). Vouchers are per-device
 * append-only cash facts: two receptionists recording the same bill offline
 * are BOTH facts (no held state — expenses lack an invoice natural key,
 * 08 §2.3), so this handler runs READ COMMITTED, not serializable —
 * `fees.recordPayment` is the one sanctioned serializable case.
 *
 * Rebase obligations (sync-decision §5):
 * - re-verify `expenses:create` against CURRENT permissions;
 * - idempotent replay by the client-minted voucher UUID returns the SAME
 *   official `voucher_no`;
 * - re-validate the category against current state (a category deleted while
 *   the device was offline → deterministic `EXP_CATEGORY_NOT_FOUND` dead
 *   letter);
 * - allocate `voucher_no` from `number_sequences (kind='voucher')` ONLY after
 *   every check passed (gapless book, ADR-3) and return it as ack `effects`;
 * - never reject a cash fact for period bookkeeping — a voucher synced after
 *   month close posts normally and surfaces in reconciliation (08 §1.12).
 *
 * Vouchers land as `status='recorded'`; admin approval is a separate online
 * review gate (02 §7.2), never part of this write.
 */

const civilToDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

export const createVoucherHandler: RebaseHandler = async (tx, ctx, mutation) => {
  const args = parseMutationArgs(CreateVoucherArgsSchema, mutation.args);
  assertMasterPermission(ctx.tenant.role, "expenses:create");

  // Idempotent replay by client UUID (ADR-3).
  const existing = await tx.expenseVoucher.findFirst({
    where: { id: args.voucher_id },
    select: { voucherNo: true },
  });
  if (existing !== null) {
    return {
      mutationId: mutation.mutationId,
      status: "applied",
      effects: {
        alreadyExisted: true,
        rowVersions: [],
        ...(existing.voucherNo === null
          ? {}
          : { voucherNo: existing.voucherNo }),
      },
    };
  }

  // Zod already enforces > 0; re-assert here so a future schema loosening
  // can never write a non-positive cash fact (DB CHK is the last backstop).
  const amountPaisa = paisaFromJSON(args.amount_paisa);
  if (amountPaisa <= 0n) {
    throw new AppError(
      "EXP_AMOUNT_INVALID",
      "Voucher amount must be greater than zero.",
      400,
    );
  }

  // Category re-check against CURRENT state (tenant client hides tombstones).
  const category = await tx.expenseCategory.findFirst({
    where: { id: args.category_id },
    select: { id: true, name: true },
  });
  if (category === null) {
    throw new AppError(
      "EXP_CATEGORY_NOT_FOUND",
      "The selected expense category no longer exists.",
      404,
    );
  }

  // Business number — allocated only after every check passed (ADR-3).
  const voucherNo = await allocateBusinessNumber(
    tx,
    ctx.tenant.instituteId,
    "voucher",
  );
  const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);

  await tx.expenseVoucher.create({
    data: {
      id: args.voucher_id,
      categoryId: args.category_id,
      voucherNo,
      provisionalVoucherNo: args.provisional_voucher_no ?? null,
      amountPaisa,
      expenseDate: civilToDbDate(args.expense_date),
      payeeName: args.payee_name ?? null,
      method: args.method,
      methodRef: args.method_ref ?? null,
      description: args.description ?? null,
      status: "recorded",
      deviceId: ctx.deviceId,
      ...syncCreateStamp({
        rowVersion,
        hlc: ctx.clampedHlc,
        actor: ctx.tenant.userId,
      }),
    } as Prisma.ExpenseVoucherUncheckedCreateInput,
  });

  await writeAudit(tx, ctx.tenant, {
    action: "expenses.voucher.recorded",
    entityType: "expense_voucher",
    entityId: args.voucher_id,
    after: {
      voucher_no: voucherNo,
      provisional_voucher_no: args.provisional_voucher_no ?? null,
      category: category.name,
      amount_paisa: args.amount_paisa,
      expense_date: args.expense_date,
      method: args.method,
      payee_name: args.payee_name ?? null,
    },
    source: "sync",
  });

  return {
    mutationId: mutation.mutationId,
    status: "applied",
    effects: { voucherNo, rowVersions: [toRowVersionString(rowVersion)] },
  };
};

registerRebaseHandler(EXPENSES_CREATE_VOUCHER, {
  handler: createVoucherHandler,
  opSchemas: [EXPENSES_CREATE_VOUCHER_OP_SCHEMA],
  // Deliberately NOT serializable — see module doc.
});
