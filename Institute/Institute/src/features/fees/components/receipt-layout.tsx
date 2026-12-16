"use client";

import { formatPKR } from "@/lib/money";
import { cn } from "@/lib/utils";
import {
  formatReceiptInstant,
  isProvisionalReceipt,
  receiptAmountInWords,
  receiptBodyLines,
  receiptDisplayNo,
  type ReceiptData,
} from "@/features/fees/schemas/receipt";

/**
 * Print-CSS receipt (08 §0.3): the zero-server counter slip — offline
 * provisional printing rides `window.print()` + the global print layer
 * (globals.css, 06 §10.3). Renders the SAME {@link ReceiptData} model as the
 * server PDF template (`src/server/pdf/templates/receipt.tsx`), so the two
 * outputs can never disagree on content (numbers, words, allocations).
 *
 * Variants: `a5` (desk printer) and `thermal` (80 mm roll). The provisional
 * watermark + footer render whenever no official number exists yet
 * (sync-decision §6.2); once the push ack lands, the live mirror row updates
 * and a reprint shows the official `RCP-…` with the provisional as alias.
 */

export type ReceiptVariant = "a5" | "thermal";

export interface ReceiptLayoutProps {
  data: ReceiptData;
  /** The payment UUID — printed for reconciliation lookup (sync §6.2). */
  paymentId?: string;
  variant?: ReceiptVariant;
  className?: string;
}

export function ReceiptLayout({
  data,
  paymentId,
  variant = "a5",
  className,
}: ReceiptLayoutProps) {
  const provisional = isProvisionalReceipt(data);
  const lines = receiptBodyLines(data);

  return (
    <div
      className={cn(
        "relative mx-auto bg-white text-neutral-900",
        variant === "a5"
          ? "max-w-[148mm] p-6 text-sm"
          : "max-w-[80mm] p-2 text-xs",
        className,
      )}
      data-testid="receipt-layout"
    >
      {(provisional || data.status === "voided") && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <span
            className={cn(
              "-rotate-12 rounded border-4 px-4 py-1 text-3xl font-bold uppercase opacity-15",
              data.status === "voided"
                ? "border-red-700 text-red-700"
                : "border-blue-700 text-blue-700",
            )}
          >
            {data.status === "voided" ? "Voided" : "Provisional"}
          </span>
        </div>
      )}

      <header className="border-b-2 border-neutral-900 pb-2 text-center">
        <h1 className="text-base font-bold">{data.instituteName}</h1>
        <p className="text-xs uppercase tracking-wide text-neutral-500">
          Fee receipt
        </p>
      </header>

      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        <dt className="text-neutral-500">Receipt no</dt>
        <dd className="font-mono font-semibold">{receiptDisplayNo(data)}</dd>
        {data.receiptNo !== undefined && data.provisionalNo !== undefined && (
          <>
            <dt className="text-neutral-500">Provisional alias</dt>
            <dd className="font-mono">{data.provisionalNo}</dd>
          </>
        )}
        <dt className="text-neutral-500">Date</dt>
        <dd>{formatReceiptInstant(data.collectedAt, data.timezone)}</dd>
        <dt className="text-neutral-500">Student</dt>
        <dd>
          {data.studentName}
          {data.admissionNo === undefined ? "" : ` · ${data.admissionNo}`}
        </dd>
        {data.classLabel !== undefined && (
          <>
            <dt className="text-neutral-500">Class</dt>
            <dd>{data.classLabel}</dd>
          </>
        )}
        <dt className="text-neutral-500">Method</dt>
        <dd className="capitalize">{data.method.replace(/_/g, " ")}</dd>
        {data.cashierName !== undefined && (
          <>
            <dt className="text-neutral-500">Cashier</dt>
            <dd>{data.cashierName}</dd>
          </>
        )}
      </dl>

      <table className="mt-3 w-full border-t border-neutral-900">
        <tbody>
          {lines.map((line) => (
            <tr key={line.label} className="border-b border-neutral-200">
              <td className="py-1 pr-2">{line.label}</td>
              <td className="py-1 text-right font-mono">
                {formatPKR(line.amountPaisa)}
              </td>
            </tr>
          ))}
          <tr>
            <td className="py-1 pr-2 font-semibold">Amount received</td>
            <td className="py-1 text-right font-mono font-semibold">
              {formatPKR(data.amountPaisa)}
            </td>
          </tr>
          {data.balanceAfterPaisa !== undefined && (
            <tr>
              <td className="py-1 pr-2 text-neutral-500">
                Outstanding after payment
                {data.balanceAsOfLastSync === true ? " (as of last sync)" : ""}
              </td>
              <td className="py-1 text-right font-mono">
                {formatPKR(data.balanceAfterPaisa)}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <p className="mt-2 text-xs italic">
        Amount in words: {receiptAmountInWords(data)}
      </p>
      {data.voidReason !== undefined && (
        <p className="mt-1 text-xs font-semibold text-red-700">
          VOIDED — {data.voidReason}
        </p>
      )}

      <footer className="mt-3 space-y-1 border-t border-neutral-300 pt-2 text-[10px] text-neutral-500">
        {provisional && (
          <p>Provisional receipt — official number issues on sync.</p>
        )}
        {paymentId !== undefined && (
          <p className="font-mono">Payment ref: {paymentId}</p>
        )}
        {data.receiptFooter !== undefined && <p>{data.receiptFooter}</p>}
      </footer>
    </div>
  );
}

/** Print trigger for the collect screen ("print slip" button, 06 §10.3). */
export function printReceipt(): void {
  window.print();
}
