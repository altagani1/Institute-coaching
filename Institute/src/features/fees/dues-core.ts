import type { AllocatableInvoice } from "@/lib/fee-allocation";
import { type Paisa } from "@/lib/money";
import type { MirrorRow } from "@/offline/db";
import {
  invoicePeriodLabel,
  paisaFromMirror,
} from "@/features/fees/schemas/receipt";

/**
 * Pure fees derivations over MIRROR rows (08 §1.6/§1.8) — the shared math of
 * the collect screen's dues panel and the student ledger. No Dexie, no React:
 * `hooks.ts` feeds it live rows; the unit suite feeds it fixtures. All money
 * is bigint paisa (ADR-7); mirror rows carry paisa as decimal strings.
 *
 * The TWO binding formulas (02 §6.6/§6.7 — derived credit, no credits table):
 * - outstanding  = Σ max(net_paisa − paid_paisa, 0) over non-voided invoices
 * - credit       = Σ confirmed payment amounts − Σ payment_allocations
 *
 * Credit is DISPLAYED SEPARATELY, never netted silently (08 §1.6).
 */

/* -------------------------------------------------------------------------- *
 * Mirror readers
 * -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Loose date → civil `YYYY-MM-DD` (pull serializes dates as ISO strings). */
const civil = (value: unknown): string => text(value).slice(0, 10);

export interface InvoiceView {
  id: string;
  invoiceNo: string;
  /** First-of-month civil date, or null for ad-hoc invoices. */
  period: string | null;
  dueDate: string;
  grossPaisa: Paisa;
  discountPaisa: Paisa;
  finePaisa: Paisa;
  netPaisa: Paisa;
  paidPaisa: Paisa;
  remainderPaisa: Paisa;
  status: string;
  /** Balance outstanding past the due date (as of `today`). */
  overdue: boolean;
  createdAt: string;
  pending: boolean;
}

export function invoiceViewFromMirror(
  row: MirrorRow,
  today: string,
): InvoiceView {
  const netPaisa = paisaFromMirror(row["net_paisa"]);
  const paidPaisa = paisaFromMirror(row["paid_paisa"]);
  const remainder = netPaisa - paidPaisa;
  const remainderPaisa = remainder > 0n ? remainder : 0n;
  const status = text(row["status"]);
  const dueDate = civil(row["due_date"]);
  const periodText = civil(row["period"]);
  return {
    id: row.id,
    invoiceNo: text(row["invoice_no"]),
    period: periodText === "" ? null : periodText,
    dueDate,
    grossPaisa: paisaFromMirror(row["gross_paisa"]),
    discountPaisa: paisaFromMirror(row["discount_paisa"]),
    finePaisa: paisaFromMirror(row["fine_paisa"]),
    netPaisa,
    paidPaisa,
    remainderPaisa,
    status,
    overdue:
      remainderPaisa > 0n && status !== "cancelled" && dueDate !== "" && dueDate < today,
    createdAt: text(row["created_at"]),
    pending: row._pending === true,
  };
}

export interface PaymentView {
  id: string;
  /** Official number wins; provisional is the pre-sync alias (sync §6). */
  displayNo: string;
  receiptNo: string | null;
  provisionalNo: string | null;
  amountPaisa: Paisa;
  method: string;
  status: string;
  heldReason: string | null;
  collectedAt: string;
  recordedAt: string;
  deviceId: string | null;
  intendedInvoiceId: string | null;
  note: string | null;
  pending: boolean;
}

export function paymentViewFromMirror(row: MirrorRow): PaymentView {
  const receiptNo = text(row["receipt_no"]);
  const provisionalNo = text(row["provisional_receipt_no"]);
  return {
    id: row.id,
    displayNo: receiptNo !== "" ? receiptNo : provisionalNo !== "" ? provisionalNo : "—",
    receiptNo: receiptNo === "" ? null : receiptNo,
    provisionalNo: provisionalNo === "" ? null : provisionalNo,
    amountPaisa: paisaFromMirror(row["amount_paisa"]),
    method: text(row["method"]),
    status: text(row["status"]),
    heldReason: text(row["held_reason"]) === "" ? null : text(row["held_reason"]),
    collectedAt: text(row["collected_at"]),
    recordedAt: text(row["recorded_at"]),
    deviceId: text(row["device_id"]) === "" ? null : text(row["device_id"]),
    intendedInvoiceId:
      text(row["intended_invoice_id"]) === "" ? null : text(row["intended_invoice_id"]),
    note: text(row["notes"]) === "" ? null : text(row["notes"]),
    pending: row._pending === true,
  };
}

/** Planner input for the client-side allocation PREVIEW (same pure engine). */
export function toAllocatable(view: InvoiceView): AllocatableInvoice {
  return {
    id: view.id,
    status: view.status,
    netPaisa: view.netPaisa,
    paidPaisa: view.paidPaisa,
    dueDate: view.dueDate,
    createdAt: view.createdAt,
  };
}

/* -------------------------------------------------------------------------- *
 * Dues panel derivation (08 §1.6 collection flow)
 * -------------------------------------------------------------------------- */

export interface StudentDues {
  /** Open invoices in ALLOCATION order (oldest due first — 08 §1.6). */
  openInvoices: InvoiceView[];
  /** Σ open remainders — the "total due" the amount field defaults to. */
  totalDuePaisa: Paisa;
  /** Derived advance credit (≥ 0), shown separately, never netted. */
  creditPaisa: Paisa;
  /** Payments awaiting admin duplicate review (sync §6 G1). */
  heldPayments: PaymentView[];
  /** Locally-captured payments not yet acked (calm pending chip). */
  unsyncedPayments: PaymentView[];
}

/** Allocation order: oldest `due_date`, then `created_at`, then id. */
function compareViews(a: InvoiceView, b: InvoiceView): number {
  if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function deriveStudentDues(input: {
  invoiceRows: MirrorRow[];
  paymentRows: MirrorRow[];
  /** `payment_allocations` rows of THIS student's payments. */
  allocationRows: MirrorRow[];
  /** Civil date in the institute timezone. */
  today: string;
}): StudentDues {
  const invoices = input.invoiceRows.map((row) =>
    invoiceViewFromMirror(row, input.today),
  );
  const openInvoices = invoices
    .filter(
      (invoice) =>
        (invoice.status === "issued" || invoice.status === "partially_paid") &&
        invoice.remainderPaisa > 0n,
    )
    .sort(compareViews);

  let totalDuePaisa = 0n;
  for (const invoice of openInvoices) totalDuePaisa += invoice.remainderPaisa;

  const payments = input.paymentRows.map(paymentViewFromMirror);
  let confirmedPaisa = 0n;
  for (const payment of payments) {
    if (payment.status === "confirmed") confirmedPaisa += payment.amountPaisa;
  }
  let allocatedPaisa = 0n;
  for (const allocation of input.allocationRows) {
    allocatedPaisa += paisaFromMirror(allocation["amount_paisa"]);
  }
  const credit = confirmedPaisa - allocatedPaisa;

  return {
    openInvoices,
    totalDuePaisa,
    creditPaisa: credit > 0n ? credit : 0n,
    heldPayments: payments.filter((payment) => payment.status === "held"),
    unsyncedPayments: payments.filter(
      (payment) => payment.pending && payment.status !== "held",
    ),
  };
}

/* -------------------------------------------------------------------------- *
 * Student ledger statement (08 §1.8 — chronological union, running balance)
 * -------------------------------------------------------------------------- */

export interface LedgerLine {
  key: string;
  kind: "invoice" | "payment";
  /** Sort/display instant (invoice `created_at`; payment `collected_at`). */
  date: string;
  refNo: string;
  label: string;
  debitPaisa: Paisa | null;
  creditPaisa: Paisa | null;
  /** Running balance AFTER this line (debits − credits; voids excluded). */
  balancePaisa: Paisa;
  /** Voided payments stay listed, struck through, with zero balance effect. */
  voided: boolean;
  /** Held payments are listed but do not move the balance (no allocation). */
  held: boolean;
  pending: boolean;
  paymentId?: string;
  invoiceId?: string;
  status: string;
}

export interface LedgerStatement {
  /** Chronological, oldest first. */
  lines: LedgerLine[];
  /** Σ `net_paisa` over non-cancelled invoices. */
  totalBilledPaisa: Paisa;
  /** Σ confirmed payment amounts. */
  totalPaidPaisa: Paisa;
  /** Σ max(net − paid, 0) — what the family still owes. */
  outstandingPaisa: Paisa;
  /** Derived advance credit (02 §6.6), shown as its own closing line. */
  creditPaisa: Paisa;
}

export function buildLedgerStatement(input: {
  invoiceRows: MirrorRow[];
  paymentRows: MirrorRow[];
  allocationRows: MirrorRow[];
  today: string;
  timezone: string;
}): LedgerStatement {
  const invoices = input.invoiceRows
    .map((row) => invoiceViewFromMirror(row, input.today))
    .filter((invoice) => invoice.status !== "cancelled");
  const payments = input.paymentRows.map(paymentViewFromMirror);

  let totalBilledPaisa = 0n;
  let outstandingPaisa = 0n;
  for (const invoice of invoices) {
    totalBilledPaisa += invoice.netPaisa;
    outstandingPaisa += invoice.remainderPaisa;
  }
  let totalPaidPaisa = 0n;
  for (const payment of payments) {
    if (payment.status === "confirmed") totalPaidPaisa += payment.amountPaisa;
  }
  let allocatedPaisa = 0n;
  for (const allocation of input.allocationRows) {
    allocatedPaisa += paisaFromMirror(allocation["amount_paisa"]);
  }
  const rawCredit = totalPaidPaisa - allocatedPaisa;

  type Sortable = { date: string; rank: number; line: Omit<LedgerLine, "balancePaisa"> };
  const entries: Sortable[] = [];

  for (const invoice of invoices) {
    entries.push({
      date: invoice.createdAt !== "" ? invoice.createdAt : invoice.dueDate,
      rank: 0, // invoices before payments on equal instants
      line: {
        key: `inv:${invoice.id}`,
        kind: "invoice",
        date: invoice.createdAt !== "" ? invoice.createdAt : invoice.dueDate,
        refNo: invoice.invoiceNo,
        label: invoicePeriodLabel(invoice.period, input.timezone),
        debitPaisa: invoice.netPaisa,
        creditPaisa: null,
        voided: false,
        held: false,
        pending: invoice.pending,
        invoiceId: invoice.id,
        status: invoice.status,
      },
    });
  }
  for (const payment of payments) {
    entries.push({
      date: payment.collectedAt,
      rank: 1,
      line: {
        key: `pay:${payment.id}`,
        kind: "payment",
        date: payment.collectedAt,
        refNo: payment.displayNo,
        label:
          payment.status === "voided"
            ? "Payment (voided)"
            : payment.status === "held"
              ? "Payment — held for review"
              : "Payment received",
        debitPaisa: null,
        creditPaisa: payment.amountPaisa,
        voided: payment.status === "voided",
        held: payment.status === "held",
        pending: payment.pending,
        paymentId: payment.id,
        status: payment.status,
      },
    });
  }

  entries.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.line.key < b.line.key ? -1 : 1;
  });

  let balance = 0n;
  const lines: LedgerLine[] = entries.map((entry) => {
    const { line } = entry;
    if (line.debitPaisa !== null) balance += line.debitPaisa;
    if (line.creditPaisa !== null && !line.voided && !line.held) {
      balance -= line.creditPaisa;
    }
    return { ...line, balancePaisa: balance };
  });

  return {
    lines,
    totalBilledPaisa,
    totalPaidPaisa,
    outstandingPaisa,
    creditPaisa: rawCredit > 0n ? rawCredit : 0n,
  };
}

/* -------------------------------------------------------------------------- *
 * Student search matching (collect screen, 08 §1.6: search-first POS)
 * -------------------------------------------------------------------------- */

export interface SearchableStudent {
  id: string;
  name: string;
  fatherName: string;
  admissionNo: string;
  phoneLast4: string;
  classLabel: string;
  status: string;
}

/**
 * Instant local matching: case-insensitive substring on name/father name,
 * prefix on admission number, suffix digits on phone. Active students rank
 * before inactive; then alphabetical. Pure for the unit suite.
 */
export function matchStudents(
  students: readonly SearchableStudent[],
  query: string,
  limit = 8,
): SearchableStudent[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const digits = needle.replace(/\D/g, "");
  const matched = students.filter((student) => {
    if (student.name.toLowerCase().includes(needle)) return true;
    if (student.fatherName.toLowerCase().includes(needle)) return true;
    if (student.admissionNo.toLowerCase().startsWith(needle)) return true;
    if (
      digits.length >= 3 &&
      student.phoneLast4 !== "" &&
      student.phoneLast4.endsWith(digits.slice(-4))
    ) {
      return true;
    }
    return false;
  });
  return matched
    .sort((a, b) => {
      const activeDiff = Number(b.status === "active") - Number(a.status === "active");
      if (activeDiff !== 0) return activeDiff;
      return a.name.localeCompare(b.name);
    })
    .slice(0, limit);
}
