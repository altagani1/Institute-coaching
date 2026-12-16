import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  planAllocations,
  type AllocatableInvoice,
} from "@/lib/fee-allocation";

/**
 * Money-invariant property suite (roadmap step 44): a model ledger drives
 * random payment/void sequences through the SAME pure allocation engine the
 * server persists from, asserting the 02 §6.6/§6.7 invariants after every
 * step — the fast-check counterpart of the reconciliation checks in 08 §1.10:
 *
 *   1. Σ allocations(payment) ≤ amount_paisa           (per payment)
 *   2. invoice.paid_paisa = Σ allocations(invoice)     (denormalization)
 *   3. credit = Σ confirmed payments − Σ allocations ≥ 0
 *   4. no allocation references a voided payment
 *   5. allocation amounts strictly positive; paid never exceeds net
 *   6. replay idempotence: planning is deterministic, and re-applying a
 *      recorded payment's plan against post-apply state allocates nothing
 *      new for fully-settled invoices (the server's replay guard returns
 *      stored effects without re-planning; determinism is what makes the
 *      stored effects forever-valid).
 */

interface ModelInvoice {
  id: string;
  netPaisa: bigint;
  paidPaisa: bigint;
  dueDate: string;
  createdAt: string;
  status: "issued" | "partially_paid" | "paid" | "cancelled";
}

interface ModelPayment {
  id: string;
  amountPaisa: bigint;
  status: "confirmed" | "voided";
  allocations: { invoiceId: string; amountPaisa: bigint }[];
}

interface Ledger {
  invoices: ModelInvoice[];
  payments: ModelPayment[];
}

function toAllocatable(invoice: ModelInvoice): AllocatableInvoice {
  return { ...invoice };
}

/** Mirrors `applyRecordPayment`'s persistence of a plan. */
function applyPayment(
  ledger: Ledger,
  paymentId: string,
  amountPaisa: bigint,
  pinnedInvoiceId: string | undefined,
): void {
  const plan = planAllocations(
    amountPaisa,
    ledger.invoices.map(toAllocatable),
    pinnedInvoiceId,
  );
  for (const line of plan.lines) {
    const invoice = ledger.invoices.find((i) => i.id === line.invoiceId);
    if (invoice === undefined) throw new Error("plan referenced unknown invoice");
    invoice.paidPaisa = line.paidPaisaAfter;
    invoice.status = line.statusAfter;
  }
  ledger.payments.push({
    id: paymentId,
    amountPaisa,
    status: "confirmed",
    allocations: plan.lines.map((line) => ({
      invoiceId: line.invoiceId,
      amountPaisa: line.amountPaisa,
    })),
  });
}

/** Mirrors `voidPayment`: compensating removal + invoice recompute (02 §6.7). */
function applyVoid(ledger: Ledger, payment: ModelPayment): void {
  for (const allocation of payment.allocations) {
    const invoice = ledger.invoices.find((i) => i.id === allocation.invoiceId);
    if (invoice === undefined) throw new Error("orphaned allocation");
    invoice.paidPaisa -= allocation.amountPaisa;
    if (invoice.status !== "cancelled") {
      invoice.status =
        invoice.paidPaisa <= 0n
          ? "issued"
          : invoice.paidPaisa >= invoice.netPaisa
            ? "paid"
            : "partially_paid";
    }
  }
  payment.allocations = [];
  payment.status = "voided";
}

function assertInvariants(ledger: Ledger): void {
  let totalConfirmed = 0n;
  let totalAllocated = 0n;

  for (const payment of ledger.payments) {
    const allocated = payment.allocations.reduce(
      (sum, a) => sum + a.amountPaisa,
      0n,
    );
    // (4) voided payments hold no allocations.
    if (payment.status === "voided") {
      expect(payment.allocations).toHaveLength(0);
      continue;
    }
    // (1) Σ allocations ≤ amount; (5) strictly positive lines.
    expect(allocated <= payment.amountPaisa).toBe(true);
    for (const a of payment.allocations) {
      expect(a.amountPaisa > 0n).toBe(true);
    }
    totalConfirmed += payment.amountPaisa;
    totalAllocated += allocated;
  }

  // (3) derived credit is non-negative.
  expect(totalConfirmed - totalAllocated >= 0n).toBe(true);

  for (const invoice of ledger.invoices) {
    // (2) paid_paisa denormalization equals the allocation sum.
    const allocationSum = ledger.payments
      .flatMap((p) => p.allocations)
      .filter((a) => a.invoiceId === invoice.id)
      .reduce((sum, a) => sum + a.amountPaisa, 0n);
    expect(invoice.paidPaisa).toBe(allocationSum);
    // (5) never over-allocated past net.
    expect(invoice.paidPaisa <= invoice.netPaisa).toBe(true);
    expect(invoice.paidPaisa >= 0n).toBe(true);
    // status consistency (cancelled fixtures start unpaid and stay unpaid).
    if (invoice.status === "issued") expect(invoice.paidPaisa).toBe(0n);
    if (invoice.status === "partially_paid") {
      expect(invoice.paidPaisa > 0n && invoice.paidPaisa < invoice.netPaisa).toBe(
        true,
      );
    }
    if (invoice.status === "paid") {
      expect(invoice.paidPaisa).toBe(invoice.netPaisa);
    }
  }
}

/* -------------------------------------------------------------------------- *
 * Arbitraries
 * -------------------------------------------------------------------------- */

const paisaArb = fc
  .bigInt({ min: 1n, max: 5_000_000n })
  .map((value) => value);

const invoiceArb = (index: number) =>
  fc
    .record({
      netPaisa: paisaArb,
      dueDay: fc.integer({ min: 1, max: 28 }),
      month: fc.integer({ min: 1, max: 12 }),
      cancelled: fc.boolean(),
    })
    .map(
      (r): ModelInvoice => ({
        id: `invoice-${index}`,
        netPaisa: r.netPaisa,
        paidPaisa: 0n,
        dueDate: `2026-${String(r.month).padStart(2, "0")}-${String(r.dueDay).padStart(2, "0")}`,
        createdAt: `2026-01-01T00:00:00.${String(index).padStart(3, "0")}Z`,
        status: r.cancelled ? "cancelled" : "issued",
      }),
    );

const invoicesArb = fc
  .integer({ min: 0, max: 6 })
  .chain((n) =>
    n === 0
      ? fc.constant([] as ModelInvoice[])
      : fc.tuple(...Array.from({ length: n }, (_, i) => invoiceArb(i))),
  )
  .map((invoices) => [...invoices]);

type Op =
  | { kind: "pay"; amountPaisa: bigint; pinIndex: number | undefined }
  | { kind: "void"; paymentIndex: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc
      .record({
        amountPaisa: paisaArb,
        pinIndex: fc.option(fc.nat({ max: 9 }), { nil: undefined }),
      })
      .map((r): Op => ({ kind: "pay", ...r })) },
  { weight: 1, arbitrary: fc
      .nat({ max: 30 })
      .map((paymentIndex): Op => ({ kind: "void", paymentIndex })) },
);

/* -------------------------------------------------------------------------- *
 * Properties
 * -------------------------------------------------------------------------- */

describe("allocation-engine money invariants (fast-check)", () => {
  it("hold across random payment/void sequences", () => {
    fc.assert(
      fc.property(
        invoicesArb,
        fc.array(opArb, { minLength: 1, maxLength: 25 }),
        (initialInvoices, ops) => {
          const ledger: Ledger = {
            invoices: initialInvoices.map((invoice) => ({ ...invoice })),
            payments: [],
          };
          let nextPayment = 0;

          for (const op of ops) {
            if (op.kind === "pay") {
              const pinned =
                op.pinIndex === undefined
                  ? undefined
                  : ledger.invoices[op.pinIndex % Math.max(ledger.invoices.length, 1)]
                      ?.id;
              applyPayment(
                ledger,
                `payment-${nextPayment++}`,
                op.amountPaisa,
                pinned,
              );
            } else {
              const confirmed = ledger.payments.filter(
                (p) => p.status === "confirmed",
              );
              const target = confirmed[op.paymentIndex % Math.max(confirmed.length, 1)];
              if (target !== undefined) applyVoid(ledger, target);
            }
            assertInvariants(ledger);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("planning is deterministic (replay returns identical allocations)", () => {
    fc.assert(
      fc.property(invoicesArb, paisaArb, (invoices, amount) => {
        const once = planAllocations(amount, invoices.map(toAllocatable));
        const twice = planAllocations(amount, invoices.map(toAllocatable));
        expect(twice).toEqual(once);
      }),
      { numRuns: 100 },
    );
  });

  it("a settled ledger absorbs nothing more (re-apply allocates zero)", () => {
    fc.assert(
      fc.property(invoicesArb, paisaArb, (invoices, amount) => {
        const ledger: Ledger = {
          invoices: invoices.map((invoice) => ({ ...invoice })),
          payments: [],
        };
        // Pay until every open invoice is settled.
        const outstanding = ledger.invoices
          .filter((i) => i.status !== "cancelled")
          .reduce((sum, i) => sum + i.netPaisa, 0n);
        if (outstanding > 0n) {
          applyPayment(ledger, "settle-all", outstanding, undefined);
        }
        // Any further payment is pure advance credit — zero allocations.
        const plan = planAllocations(amount, ledger.invoices.map(toAllocatable));
        expect(plan.lines).toHaveLength(0);
        expect(plan.creditRemainderPaisa).toBe(amount);
        assertInvariants(ledger);
      }),
      { numRuns: 100 },
    );
  });
});
