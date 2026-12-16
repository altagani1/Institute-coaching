import { beforeEach, describe, expect, it } from "vitest";

import { newId } from "@/lib/ids";
import type { HlcString } from "@/lib/sync-protocol";
import { enqueueMutation } from "@/offline/outbox";
import type { MirrorRow } from "@/offline/db";
import { getSyncState } from "@/offline/db";
import {
  createTestDb,
  seedRegisteredDevice,
  seedSession,
} from "@/offline/test-kit";

// Side-effect registration (mutation type + ack applier).
import {
  applyRecordPaymentAck,
  nextProvisionalReceiptNo,
} from "@/features/fees/mutations.offline";
import {
  FEES_RECORD_PAYMENT,
  RecordPaymentArgsSchema,
  recordPaymentEntityIds,
  type RecordPaymentArgs,
} from "@/features/fees/schemas/payments";

const STUDENT = "0198d100-0000-7000-8000-000000000001";
const INVOICE_OLD = "0198d100-0000-7000-8000-000000000011";
const INVOICE_NEW = "0198d100-0000-7000-8000-000000000012";

function invoiceRow(
  id: string,
  overrides: Partial<MirrorRow> = {},
): MirrorRow {
  return {
    id,
    student_id: STUDENT,
    status: "issued",
    net_paisa: "100000",
    paid_paisa: "0",
    due_date: "2026-07-10",
    created_at: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function paymentArgs(overrides: Partial<RecordPaymentArgs> = {}): RecordPaymentArgs {
  return RecordPaymentArgsSchema.parse({
    paymentId: newId(),
    studentId: STUDENT,
    amountPaisa: "150000",
    method: "cash",
    collectedAt: "2026-07-26T09:00:00.000Z",
    provisionalNo: "PRV-K7QX-000001",
    ...overrides,
  });
}

describe("fees.recordPayment offline capture", () => {
  let db: ReturnType<typeof createTestDb>;

  beforeEach(async () => {
    db = createTestDb();
    await seedRegisteredDevice(db);
    await seedSession(db);
    await db.fee_invoices.bulkPut([
      invoiceRow(INVOICE_OLD, { due_date: "2026-06-10" }),
      invoiceRow(INVOICE_NEW, { due_date: "2026-07-10" }),
    ]);
  });

  it("allocates sequential provisional numbers from sync_state", async () => {
    expect(await nextProvisionalReceiptNo(db)).toBe("PRV-K7QX-000001");
    expect(await nextProvisionalReceiptNo(db)).toBe("PRV-K7QX-000002");
    expect(await getSyncState(db, "localReceiptSeq")).toBe(2);
  });

  it("optimistically mirrors the payment and the allocation preview", async () => {
    const args = paymentArgs();
    await enqueueMutation(db, {
      type: FEES_RECORD_PAYMENT,
      args,
      entityIds: recordPaymentEntityIds(args),
    });

    const payment = await db.fee_payments.get(args.paymentId);
    expect(payment).toMatchObject({
      student_id: STUDENT,
      amount_paisa: "150000",
      method: "cash",
      status: "confirmed",
      receipt_no: null,
      provisional_receipt_no: "PRV-K7QX-000001",
      _pending: true,
    });

    // Preview follows the binding order: oldest due first, then next.
    const oldInvoice = await db.fee_invoices.get(INVOICE_OLD);
    expect(oldInvoice).toMatchObject({
      paid_paisa: "100000",
      status: "paid",
      _pending: true,
    });
    const newInvoice = await db.fee_invoices.get(INVOICE_NEW);
    expect(newInvoice).toMatchObject({
      paid_paisa: "50000",
      status: "partially_paid",
      _pending: true,
    });
  });

  it("pins the intended invoice first in the preview", async () => {
    const args = paymentArgs({
      amountPaisa: "40000",
      intendedInvoiceId: INVOICE_NEW,
    });
    await enqueueMutation(db, {
      type: FEES_RECORD_PAYMENT,
      args,
      entityIds: recordPaymentEntityIds(args),
    });
    expect(await db.fee_invoices.get(INVOICE_NEW)).toMatchObject({
      paid_paisa: "40000",
      status: "partially_paid",
    });
    expect(await db.fee_invoices.get(INVOICE_OLD)).toMatchObject({
      paid_paisa: "0",
      status: "issued",
    });
  });

  it("rejects schema-invalid captures at the enqueue boundary", async () => {
    const args = { ...paymentArgs(), amountPaisa: "0" };
    await expect(
      enqueueMutation(db, {
        type: FEES_RECORD_PAYMENT,
        args,
        entityIds: [STUDENT],
      }),
    ).rejects.toMatchObject({ code: "VAL_INVALID_INPUT" });
    expect(await db.fee_payments.count()).toBe(0);
  });

  it("ack applier swaps provisional → official number and writes allocations", async () => {
    const args = paymentArgs();
    const enqueued = await enqueueMutation(db, {
      type: FEES_RECORD_PAYMENT,
      args,
      entityIds: recordPaymentEntityIds(args),
    });

    const allocationId = newId();
    await applyRecordPaymentAck(
      db,
      { args, hlc: enqueued.hlc },
      {
        mutationId: enqueued.mutationId,
        status: "applied",
        effects: {
          receiptNo: "RCP-000042",
          allocations: [
            { id: allocationId, invoiceId: INVOICE_OLD, amountPaisa: "100000" },
            { id: newId(), invoiceId: INVOICE_NEW, amountPaisa: "50000" },
          ],
          invoiceStatuses: {
            [INVOICE_OLD]: { status: "paid", paidPaisa: "100000" },
            [INVOICE_NEW]: { status: "partially_paid", paidPaisa: "50000" },
          },
          creditRemainderPaisa: "0",
          rowVersions: [],
        },
      },
    );

    const payment = await db.fee_payments.get(args.paymentId);
    expect(payment).toMatchObject({
      receipt_no: "RCP-000042",
      provisional_receipt_no: "PRV-K7QX-000001",
      status: "confirmed",
    });
    expect(payment?._pending).toBeUndefined();
    expect(payment?._hlc).toBeUndefined();

    expect(await db.payment_allocations.get(allocationId)).toMatchObject({
      payment_id: args.paymentId,
      invoice_id: INVOICE_OLD,
      amount_paisa: "100000",
    });
    const oldInvoice = await db.fee_invoices.get(INVOICE_OLD);
    expect(oldInvoice).toMatchObject({ paid_paisa: "100000", status: "paid" });
    expect(oldInvoice?._pending).toBeUndefined();
  });

  it("ack applier leaves rows re-marked by a newer local write pending", async () => {
    const args = paymentArgs();
    const enqueued = await enqueueMutation(db, {
      type: FEES_RECORD_PAYMENT,
      args,
      entityIds: recordPaymentEntityIds(args),
    });
    // Simulate a newer local write re-marking the payment row.
    await db.fee_payments
      .where(":id")
      .equals(args.paymentId)
      .modify((row: MirrorRow) => {
        row._hlc = "9999999999999-0001-K7QX" as HlcString;
      });

    await applyRecordPaymentAck(
      db,
      { args, hlc: enqueued.hlc },
      { mutationId: enqueued.mutationId, status: "applied", effects: {} },
    );
    const payment = await db.fee_payments.get(args.paymentId);
    expect(payment?._pending).toBe(true);
  });
});
