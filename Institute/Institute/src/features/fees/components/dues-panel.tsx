"use client";

import { PinIcon } from "lucide-react";

import { StatusBadge } from "@/components/detail-page/status-badge";
import { cn } from "@/lib/utils";
import { formatPKR } from "@/lib/money";
import type { StudentDues, InvoiceView } from "@/features/fees/dues-core";
import { invoicePeriodLabel } from "@/features/fees/schemas/receipt";

/**
 * The DUES PANEL (08 §1.6): a selected student's open invoices in allocation
 * order, credit balance (displayed separately, never netted) and total due.
 * Clicking an invoice pins it — the payment amount snaps to its remainder
 * and `intended_invoice_id` records the cashier's hint.
 */

export function invoiceStatusBadge(invoice: InvoiceView) {
  if (invoice.status === "paid") return <StatusBadge status="paid" />;
  if (invoice.overdue) return <StatusBadge status="overdue" />;
  if (invoice.status === "partially_paid") return <StatusBadge status="partial" />;
  if (invoice.status === "cancelled") {
    return <StatusBadge status="cancelled" label="Cancelled" />;
  }
  return <StatusBadge status="issued" label="Issued" />;
}

export function DuesPanel({
  dues,
  timezone,
  pinnedInvoiceId,
  onPinInvoice,
}: {
  dues: StudentDues;
  timezone: string;
  pinnedInvoiceId: string | undefined;
  /** Toggle the cashier pin (undefined clears it). */
  onPinInvoice: (invoiceId: string | undefined) => void;
}) {
  return (
    <div className="space-y-3">
      {dues.creditPaisa > 0n ? (
        <p className="rounded-md bg-status-paid/10 px-3 py-2 text-sm text-status-paid">
          Advance credit available: <strong>{formatPKR(dues.creditPaisa)}</strong>{" "}
          — it settles new invoices automatically and is shown separately, never
          netted.
        </p>
      ) : null}

      {dues.openInvoices.length === 0 ? (
        <p className="rounded-md border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">
          No open invoices — a payment now is saved as advance credit.
        </p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="dues-invoices">
          {dues.openInvoices.map((invoice) => {
            const pinned = pinnedInvoiceId === invoice.id;
            return (
              <li key={invoice.id}>
                <button
                  type="button"
                  onClick={() => onPinInvoice(pinned ? undefined : invoice.id)}
                  aria-pressed={pinned}
                  className={cn(
                    "flex w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60",
                    pinned && "bg-primary/5 ring-1 ring-primary/40 ring-inset",
                    invoice.overdue && "border-s-2 border-s-status-overdue",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">
                        {invoicePeriodLabel(invoice.period, timezone)}
                      </span>
                      {invoiceStatusBadge(invoice)}
                      {pinned ? (
                        <span className="flex items-center gap-1 text-xs text-primary">
                          <PinIcon className="size-3" aria-hidden />
                          pay first
                        </span>
                      ) : null}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <span className="font-mono">{invoice.invoiceNo}</span>
                      {" · due "}
                      {invoice.dueDate}
                      {invoice.finePaisa > 0n ? (
                        <span className="text-status-overdue">
                          {" · incl. fine "}
                          {formatPKR(invoice.finePaisa)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="text-right tabular-nums">
                    <div className="font-semibold">
                      {formatPKR(invoice.remainderPaisa)}
                    </div>
                    {invoice.paidPaisa > 0n ? (
                      <div className="text-xs text-muted-foreground">
                        {formatPKR(invoice.paidPaisa)} of {formatPKR(invoice.netPaisa)}{" "}
                        paid
                      </div>
                    ) : null}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex items-baseline justify-between rounded-md bg-muted/60 px-3 py-2">
        <span className="text-sm font-medium">Total due</span>
        <span
          className="text-lg font-semibold tabular-nums"
          data-testid="total-due"
        >
          {formatPKR(dues.totalDuePaisa)}
        </span>
      </div>
    </div>
  );
}
