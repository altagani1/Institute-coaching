import { paisaFromJSON, type Paisa } from "@/lib/money";

/**
 * Payment→invoice allocation engine — the PURE core of `fees.recordPayment`
 * (08 §1.6, binding order). One function, three consumers:
 *
 * 1. the server rebase handler (`services/fees/payments.ts`) — the ONLY
 *    writer of `payment_allocations` rows (allocation is derived state,
 *    single-writer at the server);
 * 2. the offline client's optimistic allocation preview against its Dexie
 *    mirror (rows marked `_pending` until the authoritative pull);
 * 3. the fast-check property suite that pins the money invariants.
 *
 * Allocation order (08 §1.6, verbatim):
 * 1. the cashier-pinned invoice first (`intended_invoice_id`), if open;
 * 2. remainder to open invoices oldest `due_date` first, then `created_at`
 *    (id as the final deterministic tiebreak);
 * 3. surplus stays UNALLOCATED — the unallocated remainder IS the advance
 *    credit (02 §6.6/§6.7: credit ≡ Σ confirmed payments − Σ allocations;
 *    there is no credits table).
 *
 * Lines are strictly positive and never exceed an invoice's remainder
 * (`net_paisa − paid_paisa`); cancelled/settled invoices are never touched.
 */

/** Invoice snapshot the planner allocates against (server row or mirror row). */
export interface AllocatableInvoice {
  id: string;
  /** 'issued' | 'partially_paid' are open; 'paid' | 'cancelled' are not. */
  status: string;
  netPaisa: Paisa;
  paidPaisa: Paisa;
  /** Sortable date string — civil `YYYY-MM-DD` or ISO instant. */
  dueDate: string;
  /** ISO instant tiebreak within one due date. */
  createdAt: string;
}

export interface AllocationLine {
  invoiceId: string;
  amountPaisa: Paisa;
  /** Invoice paid total after this line. */
  paidPaisaAfter: Paisa;
  /** Invoice status after this line: 'paid' | 'partially_paid'. */
  statusAfter: "paid" | "partially_paid";
}

export interface AllocationPlan {
  lines: AllocationLine[];
  allocatedPaisa: Paisa;
  /** The advance credit this payment leaves unallocated (≥ 0). */
  creditRemainderPaisa: Paisa;
}

const OPEN_STATUSES: ReadonlySet<string> = new Set([
  "issued",
  "partially_paid",
]);

export function invoiceRemainderPaisa(invoice: AllocatableInvoice): Paisa {
  const remainder = invoice.netPaisa - invoice.paidPaisa;
  return remainder > 0n ? remainder : 0n;
}

function isOpen(invoice: AllocatableInvoice): boolean {
  return OPEN_STATUSES.has(invoice.status) && invoiceRemainderPaisa(invoice) > 0n;
}

/** Oldest `due_date` first, then `created_at`, then id (deterministic). */
export function compareOpenInvoices(
  a: AllocatableInvoice,
  b: AllocatableInvoice,
): number {
  if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Plan the allocation of `amountPaisa` across `invoices`. Pure — the caller
 * persists the lines and the denormalized invoice columns transactionally.
 * Duplicate invoice ids are a caller bug and throw.
 */
export function planAllocations(
  amountPaisa: Paisa,
  invoices: readonly AllocatableInvoice[],
  intendedInvoiceId?: string,
): AllocationPlan {
  if (typeof amountPaisa !== "bigint" || amountPaisa <= 0n) {
    throw new RangeError("planAllocations requires positive bigint paisa");
  }
  const seen = new Set<string>();
  for (const invoice of invoices) {
    if (seen.has(invoice.id)) {
      throw new RangeError(`duplicate invoice id ${invoice.id} in allocation set`);
    }
    seen.add(invoice.id);
  }

  const open = invoices.filter(isOpen).sort(compareOpenInvoices);
  const pinned =
    intendedInvoiceId === undefined
      ? undefined
      : open.find((invoice) => invoice.id === intendedInvoiceId);
  const ordered =
    pinned === undefined
      ? open
      : [pinned, ...open.filter((invoice) => invoice.id !== pinned.id)];

  const lines: AllocationLine[] = [];
  let remaining = amountPaisa;
  for (const invoice of ordered) {
    if (remaining <= 0n) break;
    const room = invoiceRemainderPaisa(invoice);
    const take = remaining < room ? remaining : room;
    // isOpen guarantees room > 0, so every line is strictly positive.
    const paidAfter = invoice.paidPaisa + take;
    lines.push({
      invoiceId: invoice.id,
      amountPaisa: take,
      paidPaisaAfter: paidAfter,
      statusAfter: paidAfter >= invoice.netPaisa ? "paid" : "partially_paid",
    });
    remaining -= take;
  }

  return {
    lines,
    allocatedPaisa: amountPaisa - remaining,
    creditRemainderPaisa: remaining,
  };
}

/** Loose mirror row → planner input (Dexie rows carry paisa as strings). */
export function allocatableFromMirrorRow(row: {
  id: string;
  status?: unknown;
  net_paisa?: unknown;
  paid_paisa?: unknown;
  due_date?: unknown;
  created_at?: unknown;
}): AllocatableInvoice | undefined {
  if (
    typeof row.status !== "string" ||
    typeof row.due_date !== "string" ||
    typeof row.net_paisa !== "string"
  ) {
    return undefined;
  }
  try {
    return {
      id: row.id,
      status: row.status,
      netPaisa: paisaFromJSON(row.net_paisa),
      paidPaisa: paisaFromJSON(
        typeof row.paid_paisa === "string" ? row.paid_paisa : "0",
      ),
      dueDate: row.due_date,
      createdAt: typeof row.created_at === "string" ? row.created_at : "",
    };
  } catch {
    return undefined;
  }
}
