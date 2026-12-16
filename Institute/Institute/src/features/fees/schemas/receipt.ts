import { paisaFromJSON, type Paisa } from "@/lib/money";
import { amountInWordsPKR } from "@/lib/money-words";

/**
 * Receipt data model (08 §1.7) — the ONE layout definition both renderers
 * consume (08 §0.3): the print-CSS component
 * (`features/fees/components/receipt-layout.tsx`, offline provisional slips)
 * and the server PDF template (`src/server/pdf/templates/receipt.tsx`,
 * archival copy via `GET /api/v1/exports/receipts/{paymentId}`). Pure data +
 * shaping helpers; renderers add markup only, so the two outputs can never
 * disagree on content.
 */

export interface ReceiptAllocationLine {
  invoiceNo: string;
  /** e.g. "July 2026 dues" / "Ad-hoc charges". */
  periodLabel: string;
  amountPaisa: Paisa;
}

export interface ReceiptData {
  /** Letterhead (from `institutes` / `institute_settings`). */
  instituteName: string;
  receiptFooter?: string;
  timezone: string;

  /** Official gapless number — absent while unsynced/held (provisional shows). */
  receiptNo?: string;
  provisionalNo?: string;
  status: "confirmed" | "held" | "voided";
  voidReason?: string;

  /** Capture instant (`collected_at`) — the printed receipt date. */
  collectedAt: string;
  method: string;
  amountPaisa: Paisa;

  studentName: string;
  admissionNo?: string;
  /** "Class 6 · A · 2026-27" — from the active enrollment. */
  classLabel?: string;

  allocations: ReceiptAllocationLine[];
  /** This payment's unallocated remainder (advance credit, 02 §6.6). */
  creditRemainderPaisa: Paisa;
  /**
   * Remaining outstanding after this payment, as of the renderer's
   * knowledge. Offline slips print the "balance as of last sync" caveat.
   */
  balanceAfterPaisa?: Paisa;
  balanceAsOfLastSync?: boolean;

  cashierName?: string;
}

/** True when the document must carry the PROVISIONAL watermark (08 §1.7). */
export function isProvisionalReceipt(data: ReceiptData): boolean {
  return data.receiptNo === undefined || data.status === "held";
}

/** The number line: official wins; provisional is the pre-sync alias. */
export function receiptDisplayNo(data: ReceiptData): string {
  return data.receiptNo ?? data.provisionalNo ?? "—";
}

export function receiptAmountInWords(data: ReceiptData): string {
  return amountInWordsPKR(data.amountPaisa);
}

/** Allocation rows + the credit remainder as printable label/amount lines. */
export function receiptBodyLines(
  data: ReceiptData,
): { label: string; amountPaisa: Paisa }[] {
  const lines = data.allocations.map((allocation) => ({
    label: `${allocation.invoiceNo} — ${allocation.periodLabel}`,
    amountPaisa: allocation.amountPaisa,
  }));
  if (data.creditRemainderPaisa > 0n) {
    lines.push({
      label: "Advance credit (unallocated)",
      amountPaisa: data.creditRemainderPaisa,
    });
  }
  return lines;
}

const RECEIPT_DATE_FORMAT: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};

export function formatReceiptInstant(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-PK", {
    ...RECEIPT_DATE_FORMAT,
    timeZone: timezone,
  }).format(new Date(iso));
}

/** "July 2026 dues" from a `fee_invoices.period` date, or the ad-hoc label. */
export function invoicePeriodLabel(
  period: string | null | undefined,
  timezone: string,
): string {
  if (period === null || period === undefined || period === "") {
    return "Ad-hoc charges";
  }
  const month = new Intl.DateTimeFormat("en-PK", {
    month: "long",
    year: "numeric",
    timeZone: timezone,
  }).format(new Date(period));
  return `${month} dues`;
}

/** Paisa convenience for mirror-sourced (Dexie) renders. */
export function paisaFromMirror(value: unknown): Paisa {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return paisaFromJSON(typeof value === "string" ? value : "0");
}
