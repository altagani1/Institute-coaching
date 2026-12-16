import type { Transaction } from "dexie";

import { formatProvisionalNo } from "@/lib/sync-protocol";
import type { MirrorRow, OfflineDb, SyncStateRow } from "@/offline/db";
import {
  getSyncClient,
  registerAckApplier,
  registerMutation,
  type AckedPushResult,
  type EnqueuedMutation,
  type OptimisticContext,
} from "@/offline/register";
import {
  buildCreateVoucherArgs,
  CreateVoucherArgsSchema,
  EXPENSES_CREATE_VOUCHER,
  EXPENSES_CREATE_VOUCHER_OP_SCHEMA,
  voucherEntityIds,
  type CreateVoucherArgs,
  type VoucherFormValues,
} from "@/features/expenses/schemas";

/**
 * Expenses offline contributions (08 §2.2, module-kit contract): the
 * `expenses.createVoucher` mutation registration + optimistic mirror row,
 * the ack applier that swaps the provisional reference for the official
 * `voucher_no`, and the typed enqueuer — the SINGLE create path for
 * vouchers, online or offline (05 §5.2).
 *
 * Provisional numbering: vouchers share the receipts' mechanism
 * (sync-decision §6, 02 §7.2) — `PRV-{deviceCode}-{seq}` from the device's
 * `sync_state.localReceiptSeq` (one local book per device; provisionals are
 * references, not a gapless series). Unlike `students.admit`, the
 * provisional RIDES THE WIRE (`provisional_voucher_no` is a real column) so
 * the printed slip stays searchable after sync.
 *
 * Standard 5 s debounce applies — 05 §3.2 grants the bypass to
 * `fees.recordPayment` only.
 */

/* -------------------------------------------------------------------------- *
 * Registration — optimistic mirror row (05 §5.3)
 * -------------------------------------------------------------------------- */

async function applyCreateVoucherOptimistic(
  tx: Transaction,
  args: CreateVoucherArgs,
  ctx: OptimisticContext,
): Promise<void> {
  await tx.table<MirrorRow, string>("expense_vouchers").put({
    id: args.voucher_id,
    category_id: args.category_id,
    voucher_no: null,
    provisional_voucher_no: args.provisional_voucher_no ?? null,
    amount_paisa: args.amount_paisa,
    expense_date: args.expense_date,
    payee_name: args.payee_name ?? null,
    method: args.method,
    method_ref: args.method_ref ?? null,
    description: args.description ?? null,
    recurring_template_id: null,
    status: "recorded",
    _pending: true,
    _hlc: ctx.hlc,
  });
}

registerMutation<CreateVoucherArgs>({
  type: EXPENSES_CREATE_VOUCHER,
  opSchema: EXPENSES_CREATE_VOUCHER_OP_SCHEMA,
  argsSchema: CreateVoucherArgsSchema,
  optimisticApply: applyCreateVoucherOptimistic,
});

/* -------------------------------------------------------------------------- *
 * Ack applier — official voucher_no lands on the open row (05 §4.5)
 * -------------------------------------------------------------------------- */

async function createVoucherAckApplier(
  db: OfflineDb,
  entry: { args: unknown; hlc: string },
  result: AckedPushResult,
): Promise<void> {
  const parsed = CreateVoucherArgsSchema.safeParse(entry.args);
  if (!parsed.success) return;
  const effects: Record<string, unknown> = result.effects ?? {};
  const voucherNo =
    typeof effects["voucherNo"] === "string" ? effects["voucherNo"] : undefined;

  await db.expense_vouchers
    .where(":id")
    .equals(parsed.data.voucher_id)
    .modify((row: MirrorRow) => {
      if (voucherNo !== undefined) row["voucher_no"] = voucherNo;
      // Vouchers are append-only: no newer local write can re-mark this row,
      // but keep the students.admit `_hlc` guard for uniformity.
      if (row._hlc !== undefined && row._hlc !== entry.hlc) return;
      delete row._pending;
      delete row._hlc;
    });
}

registerAckApplier(EXPENSES_CREATE_VOUCHER, createVoucherAckApplier);

/* -------------------------------------------------------------------------- *
 * Typed enqueuer — the single write path (05 §5.2)
 * -------------------------------------------------------------------------- */

/** Mint the next `PRV-{deviceCode}-{seq}` from the device-local book. */
async function nextProvisionalVoucherNo(
  db: OfflineDb,
): Promise<string | undefined> {
  return db.transaction("rw", db.sync_state, async () => {
    const state = db.sync_state;
    const codeRow = (await state.get("deviceCode")) as
      | Extract<SyncStateRow, { key: "deviceCode" }>
      | undefined;
    if (codeRow === undefined) return undefined;
    const seqRow = (await state.get("localReceiptSeq")) as
      | Extract<SyncStateRow, { key: "localReceiptSeq" }>
      | undefined;
    const seq = (seqRow?.value ?? 0) + 1;
    await state.put({ key: "localReceiptSeq", value: seq });
    return formatProvisionalNo(codeRow.value, seq);
  });
}

export interface EnqueuedVoucher {
  voucherId: string;
  /** `PRV-{deviceCode}-{seq}` display alias until the ack lands. */
  provisionalNo: string | undefined;
  mutation: EnqueuedMutation;
}

/** Record-voucher submit: validate, mint provisional, enqueue. */
export async function enqueueCreateVoucher(
  db: OfflineDb,
  voucherId: string,
  values: VoucherFormValues,
): Promise<EnqueuedVoucher> {
  const provisionalNo = await nextProvisionalVoucherNo(db);
  const args = buildCreateVoucherArgs(voucherId, values, provisionalNo);
  const mutation = await getSyncClient(db).enqueue({
    type: EXPENSES_CREATE_VOUCHER,
    args,
    entityIds: voucherEntityIds(args),
  });
  return { voucherId, provisionalNo, mutation };
}
