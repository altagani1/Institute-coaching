import { describe, expect, it } from "vitest";

import {
  invoiceRemainderPaisa,
  planAllocations,
  type AllocatableInvoice,
} from "@/lib/fee-allocation";

function invoice(
  id: string,
  overrides: Partial<AllocatableInvoice> = {},
): AllocatableInvoice {
  return {
    id,
    status: "issued",
    netPaisa: 100_000n,
    paidPaisa: 0n,
    dueDate: "2026-07-10",
    createdAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("planAllocations (08 §1.6 binding order)", () => {
  it("allocates oldest due_date first, then created_at, then id", () => {
    const plan = planAllocations(250_000n, [
      invoice("b", { dueDate: "2026-07-10", createdAt: "2026-07-02T00:00:00.000Z" }),
      invoice("c", { dueDate: "2026-08-10" }),
      invoice("a", { dueDate: "2026-07-10", createdAt: "2026-07-01T00:00:00.000Z" }),
    ]);
    expect(plan.lines.map((line) => line.invoiceId)).toEqual(["a", "b", "c"]);
    expect(plan.lines.map((line) => line.amountPaisa)).toEqual([
      100_000n,
      100_000n,
      50_000n,
    ]);
    expect(plan.lines[2]?.statusAfter).toBe("partially_paid");
    expect(plan.creditRemainderPaisa).toBe(0n);
  });

  it("pins the intended invoice first, remainder oldest-first", () => {
    const plan = planAllocations(
      150_000n,
      [
        invoice("old", { dueDate: "2026-06-10" }),
        invoice("pinned", { dueDate: "2026-08-10" }),
      ],
      "pinned",
    );
    expect(plan.lines.map((line) => line.invoiceId)).toEqual(["pinned", "old"]);
    expect(plan.lines[0]?.amountPaisa).toBe(100_000n);
    expect(plan.lines[0]?.statusAfter).toBe("paid");
    expect(plan.lines[1]?.amountPaisa).toBe(50_000n);
  });

  it("ignores a pinned invoice that is not open", () => {
    const plan = planAllocations(
      50_000n,
      [
        invoice("settled", { status: "paid", paidPaisa: 100_000n }),
        invoice("open", { dueDate: "2026-07-10" }),
      ],
      "settled",
    );
    expect(plan.lines.map((line) => line.invoiceId)).toEqual(["open"]);
  });

  it("never allocates to cancelled/settled invoices; surplus stays as credit", () => {
    const plan = planAllocations(300_000n, [
      invoice("cancelled", { status: "cancelled" }),
      invoice("paid", { status: "paid", paidPaisa: 100_000n }),
      invoice("open", { netPaisa: 80_000n, paidPaisa: 30_000n }),
    ]);
    expect(plan.lines).toHaveLength(1);
    expect(plan.lines[0]?.invoiceId).toBe("open");
    expect(plan.lines[0]?.amountPaisa).toBe(50_000n);
    expect(plan.allocatedPaisa).toBe(50_000n);
    // The unallocated remainder IS the advance credit (02 §6.6).
    expect(plan.creditRemainderPaisa).toBe(250_000n);
  });

  it("an explicit advance (no open invoices) allocates nothing", () => {
    const plan = planAllocations(75_000n, []);
    expect(plan.lines).toEqual([]);
    expect(plan.creditRemainderPaisa).toBe(75_000n);
  });

  it("partial payment marks the invoice partially_paid", () => {
    const plan = planAllocations(40_000n, [invoice("i", { netPaisa: 100_000n })]);
    expect(plan.lines[0]).toMatchObject({
      invoiceId: "i",
      amountPaisa: 40_000n,
      paidPaisaAfter: 40_000n,
      statusAfter: "partially_paid",
    });
  });

  it("rejects non-positive amounts and duplicate invoice ids", () => {
    expect(() => planAllocations(0n, [])).toThrow(RangeError);
    expect(() => planAllocations(-5n, [])).toThrow(RangeError);
    expect(() => planAllocations(10n, [invoice("x"), invoice("x")])).toThrow(
      RangeError,
    );
  });

  it("invoiceRemainderPaisa floors at zero (over-paid denormalization)", () => {
    expect(
      invoiceRemainderPaisa(invoice("i", { paidPaisa: 150_000n })),
    ).toBe(0n);
  });
});
