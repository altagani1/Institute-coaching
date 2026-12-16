import "server-only";

import { AppError } from "@/lib/errors";
import type {
  ReceiptData,
  ReceiptAllocationLine,
} from "@/features/fees/schemas/receipt";
import { invoicePeriodLabel } from "@/features/fees/schemas/receipt";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";

/**
 * Receipt data loader for the archival PDF
 * (`GET /api/v1/exports/receipts/{paymentId}`, 03 §10.2 / 08 §1.7). Shapes a
 * `fee_payments` row + its allocations into the shared {@link ReceiptData}
 * model that the PDF template and the print-CSS component both render —
 * one layout definition (08 §0.3).
 */

async function classLabelFor(
  tx: TenantTransaction,
  studentId: string,
): Promise<string | undefined> {
  const enrollment = await tx.enrollment.findFirst({
    where: { studentId, status: "active", deletedAt: null },
    select: {
      class: { select: { name: true } },
      section: { select: { name: true } },
      batch: { select: { name: true } },
    },
  });
  if (enrollment === null) return undefined;
  return [
    enrollment.class.name,
    enrollment.section.name,
    enrollment.batch.name,
  ].join(" · ");
}

export async function loadReceiptData(
  ctx: TenantContext,
  paymentId: string,
): Promise<ReceiptData> {
  return withTenantTransaction(ctx, async (tx) => {
    const payment = await tx.feePayment.findFirst({
      where: { id: paymentId },
      select: {
        id: true,
        studentId: true,
        amountPaisa: true,
        method: true,
        status: true,
        receiptNo: true,
        provisionalReceiptNo: true,
        collectedAt: true,
        createdBy: true,
        student: { select: { fullName: true, admissionNo: true } },
        void: { select: { reason: true } },
        allocations: {
          select: {
            amountPaisa: true,
            invoice: { select: { invoiceNo: true, period: true } },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (payment === null) {
      throw new AppError("FEE_PAYMENT_NOT_FOUND", "Payment not found.", 404);
    }

    const [institute, settings] = await Promise.all([
      tx.institute.findFirst({ select: { name: true } }),
      tx.instituteSettings.findFirst({
        select: { timezone: true, receiptFooter: true },
      }),
    ]);
    const timezone = settings?.timezone ?? "Asia/Karachi";

    const allocations: ReceiptAllocationLine[] = payment.allocations.map(
      (allocation) => ({
        invoiceNo: allocation.invoice.invoiceNo,
        periodLabel: invoicePeriodLabel(
          allocation.invoice.period?.toISOString() ?? null,
          timezone,
        ),
        amountPaisa: allocation.amountPaisa,
      }),
    );
    const allocated = payment.allocations.reduce(
      (sum, allocation) => sum + allocation.amountPaisa,
      0n,
    );

    // Remaining outstanding AFTER this payment, as of now (08 §1.6):
    // Σ max(net − paid, 0) over the student's non-cancelled invoices.
    const invoices = await tx.feeInvoice.findMany({
      where: { studentId: payment.studentId, status: { not: "cancelled" } },
      select: { netPaisa: true, paidPaisa: true },
    });
    const balanceAfter = invoices.reduce((sum, invoice) => {
      const remainder = invoice.netPaisa - invoice.paidPaisa;
      return remainder > 0n ? sum + remainder : sum;
    }, 0n);

    const cashier =
      payment.createdBy === null
        ? null
        : await tx.user.findFirst({
            where: { id: payment.createdBy },
            select: { fullName: true },
          });

    return {
      instituteName: institute?.name ?? "Institute",
      ...(settings?.receiptFooter == null
        ? {}
        : { receiptFooter: settings.receiptFooter }),
      timezone,
      ...(payment.receiptNo === null ? {} : { receiptNo: payment.receiptNo }),
      ...(payment.provisionalReceiptNo === null
        ? {}
        : { provisionalNo: payment.provisionalReceiptNo }),
      status: payment.status,
      ...(payment.void === null ? {} : { voidReason: payment.void.reason }),
      collectedAt: payment.collectedAt.toISOString(),
      method: payment.method,
      amountPaisa: payment.amountPaisa,
      studentName: payment.student.fullName,
      ...(payment.student.admissionNo === null
        ? {}
        : { admissionNo: payment.student.admissionNo }),
      ...(await classLabelFor(tx, payment.studentId).then((label) =>
        label === undefined ? {} : { classLabel: label },
      )),
      allocations,
      creditRemainderPaisa:
        payment.status === "confirmed" ? payment.amountPaisa - allocated : 0n,
      balanceAfterPaisa: balanceAfter,
      balanceAsOfLastSync: false,
      ...(cashier === null ? {} : { cashierName: cashier.fullName }),
    };
  });
}
