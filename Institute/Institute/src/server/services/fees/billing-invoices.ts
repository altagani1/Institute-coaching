import type { Prisma } from "@prisma/client";

import {
  cancelInvoiceSchema,
  createAdHocInvoiceSchema,
  type CancelInvoiceInput,
  type CreateAdHocInvoiceInput,
} from "@/features/fees/schemas/billing";
import { todayInZone, type CivilDate } from "@/lib/dates";
import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import { writeAudit } from "@/server/services/audit";
import { assertPeriodOpen } from "@/server/services/fees/billing";
import {
  civilToDbDate,
  requirePermission,
} from "@/server/services/fees/billing-shared";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import {
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Manual invoice ops (08 §1.5, prompt scope §6): ad-hoc invoices (exam fees,
 * standalone fines, corrections) and cancellation. Both online-only Server
 * Action surfaces, `fees:update` (admin — receptionists hold no fees:update
 * per ADR-5 row 7, which is the enforcement point for "receptionists cannot
 * issue charges").
 */

export interface AdHocInvoiceView {
  invoiceId: string;
  invoiceNo: string;
  netPaisa: string;
}

/**
 * Ad-hoc invoice: `period` NULL (no monthly uniqueness), lines are plain
 * `charge` items. Deliberately does NOT auto-consume advance credit — the
 * dues job is the only automatic allocator (02 §6.6); ad-hoc charges settle
 * through the normal collection flow where the cashier sees the credit.
 */
export async function createAdHocInvoice(
  ctx: TenantContext,
  rawInput: CreateAdHocInvoiceInput,
): Promise<AdHocInvoiceView> {
  requirePermission(ctx, "fees:update");
  const input = createAdHocInvoiceSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const student = await tx.student.findFirst({
      where: { id: input.studentId },
      select: { id: true },
    });
    if (student === null) {
      throw notFoundError("STU_NOT_FOUND", "Student not found.");
    }
    const enrollment = await tx.enrollment.findFirst({
      where: { studentId: input.studentId, status: "active" },
      select: { id: true },
    });
    if (enrollment === null) {
      throw new AppError(
        "FEE_NO_ACTIVE_ENROLLMENT",
        "The student has no active enrollment to bill against.",
        409,
      );
    }

    // Backdated charges into closed books are rejected online (08 §2.2).
    const settings = await tx.instituteSettings.findFirst({
      select: { timezone: true },
    });
    const today = todayInZone(settings?.timezone ?? "Asia/Karachi");
    await assertPeriodOpen(tx, today, "FEE_PERIOD_CLOSED");

    const grossPaisa = input.lines.reduce(
      (sum, line) => sum + BigInt(line.amountPaisa),
      0n,
    );

    // All business checks passed — only now consume an invoice number (ADR-3).
    const invoiceNo = await allocateBusinessNumber(tx, ctx.instituteId, "invoice");
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      1 + input.lines.length,
    );
    let versionIndex = 0;
    const nextStamp = () =>
      syncCreateStamp({
        rowVersion: rowVersions[versionIndex++] ?? 0n,
        hlc: serverHlc(),
        actor: ctx.userId,
      });

    const invoiceId = newId();
    await tx.feeInvoice.create({
      data: {
        id: invoiceId,
        studentId: input.studentId,
        enrollmentId: enrollment.id,
        invoiceNo,
        period: null,
        dueDate: civilToDbDate(input.dueDate as CivilDate),
        grossPaisa,
        discountPaisa: 0n,
        finePaisa: 0n,
        netPaisa: grossPaisa,
        paidPaisa: 0n,
        status: "issued",
        ...nextStamp(),
      } as Prisma.FeeInvoiceUncheckedCreateInput,
    });
    for (const line of input.lines) {
      await tx.feeInvoiceItem.create({
        data: {
          id: newId(),
          invoiceId,
          lineType: "charge",
          label: line.label,
          amountPaisa: BigInt(line.amountPaisa),
          ...nextStamp(),
        } as Prisma.FeeInvoiceItemUncheckedCreateInput,
      });
    }

    await writeAudit(tx, ctx, {
      action: "fees.invoice.issued",
      entityType: "fee_invoice",
      entityId: invoiceId,
      after: {
        student_id: input.studentId,
        invoice_no: invoiceNo,
        due_date: input.dueDate,
        net_paisa: grossPaisa.toString(),
        lines: input.lines.length,
      },
    });

    return { invoiceId, invoiceNo, netPaisa: grossPaisa.toString() };
  });
}

export interface CancelledInvoiceView {
  invoiceId: string;
}

/**
 * Cancellation is a status flip, never a delete (the invoice number stays in
 * the book), and is possible ONLY while nothing has been allocated against
 * the invoice (08 prompt §6) — money already applied must be voided/moved
 * through the payment flow first.
 */
export async function cancelInvoice(
  ctx: TenantContext,
  rawInput: CancelInvoiceInput,
): Promise<CancelledInvoiceView> {
  requirePermission(ctx, "fees:update");
  const input = cancelInvoiceSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const invoice = await tx.feeInvoice.findFirst({
      where: { id: input.invoiceId },
      select: { id: true, status: true, paidPaisa: true, invoiceNo: true },
    });
    if (invoice === null) {
      throw notFoundError("FEE_INVOICE_NOT_FOUND", "Invoice not found.");
    }
    if (invoice.status === "cancelled") {
      throw new AppError(
        "FEE_INVOICE_CANCELLED",
        "The invoice is already cancelled.",
        409,
      );
    }
    const allocations = await tx.paymentAllocation.count({
      where: { invoiceId: invoice.id },
    });
    if (allocations > 0 || invoice.paidPaisa > 0n) {
      throw new AppError(
        "FEE_INVOICE_ALLOCATED",
        "Payments are allocated against this invoice — void or reallocate them first.",
        409,
        { details: { allocations } },
      );
    }

    const [rowVersion] = await allocateRowVersions(tx, ctx.instituteId, 1);
    await tx.feeInvoice.update({
      where: { id: invoice.id },
      data: {
        status: "cancelled",
        ...syncUpdateStamp({
          rowVersion: rowVersion ?? 0n,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });

    await writeAudit(tx, ctx, {
      action: "fees.invoice.cancelled",
      entityType: "fee_invoice",
      entityId: invoice.id,
      before: { status: invoice.status, invoice_no: invoice.invoiceNo },
      after: { status: "cancelled", reason: input.reason },
    });

    return { invoiceId: invoice.id };
  });
}
