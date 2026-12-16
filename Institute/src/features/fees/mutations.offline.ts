import type { Transaction } from "dexie";

import { newId } from "@/lib/ids";
import {
  allocatableFromMirrorRow,
  planAllocations,
  type AllocatableInvoice,
} from "@/lib/fee-allocation";
import { AppError } from "@/lib/errors";
import { paisaFromJSON, paisaToJSON } from "@/lib/money";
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
  FEES_RECORD_PAYMENT,
  FEES_RECORD_PAYMENT_OP_SCHEMA,
  RecordPaymentArgsSchema,
  RecordPaymentEffectsSchema,
  RecordPaymentInputSchema,
  recordPaymentEntityIds,
  type RecordPaymentArgs,
  type RecordPaymentInput,
} from "@/features/fees/schemas/payments";

/**
 * Fees offline contributions — the client half of the payments core
 * (sync-decision §6 F-category, 08 §1.6/§1.7):
 *
 * - `fees.recordPayment` mutation registration: the SINGLE write path for
 *   collections, online or offline (03 §1.1 — no Server Action exists). The
 *   optimistic apply mirrors the payment `_pending` and renders the local
 *   allocation PREVIEW (authoritative `payment_allocations` arrive via pull
 *   and replace it — allocation is server-derived, single-writer).
 * - the ack applier hot-swapping the provisional slip number for the
 *   official gapless `receiptNo` the moment the push ack lands (05 §4.5).
 * - {@link recordPaymentOffline}, the typed enqueuer every screen calls. It
 *   is a `DEBOUNCE_BYPASS_MUTATION_TYPES` member, so the engine flushes
 *   immediately after capture — cash wants the shortest at-risk window.
 *
 * `held` results never reach the ack applier (they are not `applied`): the
 * `_pending` mirror row stands until the pull delivers the canonical row
 * with `status='held'`, which drives the held chip (StatusBadge).
 */

/* -------------------------------------------------------------------------- *
 * Provisional receipt numbers (sync-decision §6.2)
 * -------------------------------------------------------------------------- */

/**
 * Allocate the next `PRV-{deviceCode}-{seq}` from `sync_state` in one Dexie
 * transaction. Runs BEFORE enqueue because the number travels in the wire
 * args (both numbers persist server-side). A seq consumed by a capture that
 * later fails validation simply skips — provisional books may gap; only the
 * official RCP book is gapless (ADR-3).
 */
export async function nextProvisionalReceiptNo(db: OfflineDb): Promise<string> {
  return db.transaction("rw", db.sync_state, async (tx) => {
    const state = tx.table<SyncStateRow, string>("sync_state");
    const codeRow = (await state.get("deviceCode")) as
      | Extract<SyncStateRow, { key: "deviceCode" }>
      | undefined;
    if (codeRow === undefined) {
      throw new AppError(
        "SYNC_DEVICE_NOT_REGISTERED",
        "This device has not been registered for sync — go online once before collecting fees.",
        409,
      );
    }
    const seqRow = (await state.get("localReceiptSeq")) as
      | Extract<SyncStateRow, { key: "localReceiptSeq" }>
      | undefined;
    const seq = (seqRow?.value ?? 0) + 1;
    await state.put({ key: "localReceiptSeq", value: seq });
    return formatProvisionalNo(codeRow.value, seq);
  });
}

/* -------------------------------------------------------------------------- *
 * Optimistic apply — mirror payment + allocation preview (08 §1.6.4)
 * -------------------------------------------------------------------------- */

async function openMirrorInvoices(
  tx: Transaction,
  studentId: string,
): Promise<AllocatableInvoice[]> {
  const rows = await tx
    .table<MirrorRow, string>("fee_invoices")
    .where("student_id")
    .equals(studentId)
    .toArray();
  return rows
    .map((row) => allocatableFromMirrorRow(row))
    .filter((invoice): invoice is AllocatableInvoice => invoice !== undefined);
}

async function applyRecordPaymentOptimistic(
  tx: Transaction,
  args: RecordPaymentArgs,
  ctx: OptimisticContext,
): Promise<void> {
  const marker = { _pending: true as const, _hlc: ctx.hlc };

  await tx.table<MirrorRow, string>("fee_payments").put({
    id: args.paymentId,
    student_id: args.studentId,
    intended_invoice_id: args.intendedInvoiceId ?? null,
    amount_paisa: args.amountPaisa,
    method: args.method,
    status: "confirmed",
    receipt_no: null,
    provisional_receipt_no: args.provisionalNo,
    collected_at: args.collectedAt,
    notes: args.note ?? null,
    ...marker,
  });

  // Allocation preview: same pure engine the server runs, over the mirror.
  const invoices = await openMirrorInvoices(tx, args.studentId);
  const plan = planAllocations(
    paisaFromJSON(args.amountPaisa),
    invoices,
    args.intendedInvoiceId,
  );
  const invoiceTable = tx.table<MirrorRow, string>("fee_invoices");
  for (const line of plan.lines) {
    await invoiceTable
      .where(":id")
      .equals(line.invoiceId)
      .modify((row: MirrorRow) => {
        row["paid_paisa"] = paisaToJSON(line.paidPaisaAfter);
        row["status"] = line.statusAfter;
        row._pending = true;
        row._hlc = ctx.hlc;
      });
  }
}

registerMutation<RecordPaymentArgs>({
  type: FEES_RECORD_PAYMENT,
  opSchema: FEES_RECORD_PAYMENT_OP_SCHEMA,
  argsSchema: RecordPaymentArgsSchema,
  optimisticApply: applyRecordPaymentOptimistic,
});

/* -------------------------------------------------------------------------- *
 * Ack applier — provisional → official receiptNo + authoritative allocations
 * -------------------------------------------------------------------------- */

function clearMarker(row: MirrorRow, entryHlc: string): boolean {
  // A newer local edit re-marked the row; its own ack clears it.
  if (row._hlc !== undefined && row._hlc !== entryHlc) return false;
  delete row._pending;
  delete row._hlc;
  return true;
}

export async function applyRecordPaymentAck(
  db: OfflineDb,
  entry: { args: unknown; hlc: string },
  result: AckedPushResult,
): Promise<void> {
  const parsedArgs = RecordPaymentArgsSchema.safeParse(entry.args);
  if (!parsedArgs.success) return;
  const args = parsedArgs.data;
  const effects = RecordPaymentEffectsSchema.safeParse(result.effects);

  await db.transaction(
    "rw",
    [db.fee_payments, db.payment_allocations, db.fee_invoices],
    async () => {
      await db.fee_payments
        .where(":id")
        .equals(args.paymentId)
        .modify((row: MirrorRow) => {
          if (!clearMarker(row, entry.hlc)) return;
          if (effects.success) {
            row["receipt_no"] = effects.data.receiptNo;
            row["status"] = "confirmed";
          }
        });
      if (!effects.success) return;

      for (const allocation of effects.data.allocations) {
        await db.payment_allocations.put({
          id: allocation.id,
          payment_id: args.paymentId,
          invoice_id: allocation.invoiceId,
          amount_paisa: allocation.amountPaisa,
        });
      }
      for (const [invoiceId, snapshot] of Object.entries(
        effects.data.invoiceStatuses,
      )) {
        await db.fee_invoices
          .where(":id")
          .equals(invoiceId)
          .modify((row: MirrorRow) => {
            row["paid_paisa"] = snapshot.paidPaisa;
            row["status"] = snapshot.status;
            clearMarker(row, entry.hlc);
          });
      }
    },
  );
}

registerAckApplier(FEES_RECORD_PAYMENT, applyRecordPaymentAck);

/* -------------------------------------------------------------------------- *
 * Typed enqueuer — the single write path (05 §5.2)
 * -------------------------------------------------------------------------- */

export interface RecordedPayment {
  paymentId: string;
  /** Printed on the provisional slip; alias of the official number forever. */
  provisionalNo: string;
  mutation: EnqueuedMutation;
}

/**
 * Collect a payment (POS flow, 08 §1.6): validate → mint `paymentId` +
 * provisional number → enqueue (outbox row + optimistic mirror + preview in
 * ONE Dexie transaction). The engine's `notifyEnqueued` flushes immediately
 * for this type (debounce bypass), so online captures ack within the same
 * interaction and the receipt view live-updates to the official number.
 */
export async function recordPaymentOffline(
  db: OfflineDb,
  input: RecordPaymentInput,
): Promise<RecordedPayment> {
  const parsed = RecordPaymentInputSchema.parse(input);
  const provisionalNo = await nextProvisionalReceiptNo(db);
  const args: RecordPaymentArgs = RecordPaymentArgsSchema.parse({
    paymentId: newId(),
    studentId: parsed.studentId,
    amountPaisa: parsed.amountPaisa,
    method: parsed.method,
    ...(parsed.intendedInvoiceId === undefined
      ? {}
      : { intendedInvoiceId: parsed.intendedInvoiceId }),
    collectedAt: parsed.collectedAt ?? new Date().toISOString(),
    ...(parsed.note === undefined ? {} : { note: parsed.note }),
    provisionalNo,
  } satisfies RecordPaymentArgs);

  const mutation = await getSyncClient(db).enqueue({
    type: FEES_RECORD_PAYMENT,
    args,
    entityIds: recordPaymentEntityIds(args),
  });

  return { paymentId: args.paymentId, provisionalNo, mutation };
}
