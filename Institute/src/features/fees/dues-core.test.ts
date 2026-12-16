import { describe, expect, it } from "vitest";

import type { MirrorRow } from "@/offline/db";

import {
  buildLedgerStatement,
  deriveStudentDues,
  invoiceViewFromMirror,
  matchStudents,
  paymentViewFromMirror,
  type SearchableStudent,
} from "./dues-core";

/**
 * Dues-panel + ledger derivation over mirror fixtures (08 §1.6/§1.8) — the
 * money math the collect screen renders. Binding formulas under test:
 * outstanding = Σ max(net − paid, 0); credit = Σ confirmed − Σ allocations.
 */

const TODAY = "2026-07-15";
const TZ = "Asia/Karachi";

let seq = 0;
const uid = (): string => `00000000-0000-7000-8000-${String(++seq).padStart(12, "0")}`;

function invoice(overrides: Partial<MirrorRow> = {}): MirrorRow {
  return {
    id: uid(),
    student_id: "s1",
    invoice_no: `INV-${String(seq).padStart(6, "0")}`,
    period: "2026-07-01",
    due_date: "2026-07-10",
    gross_paisa: "500000",
    discount_paisa: "0",
    fine_paisa: "0",
    net_paisa: "500000",
    paid_paisa: "0",
    status: "issued",
    created_at: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function payment(overrides: Partial<MirrorRow> = {}): MirrorRow {
  return {
    id: uid(),
    student_id: "s1",
    amount_paisa: "500000",
    method: "cash",
    status: "confirmed",
    receipt_no: null,
    provisional_receipt_no: "PRV-K7QX-000001",
    collected_at: "2026-07-12T09:00:00.000Z",
    recorded_at: "2026-07-12T09:00:05.000Z",
    device_id: "d1",
    ...overrides,
  };
}

function allocation(paymentId: string, invoiceId: string, amount: string): MirrorRow {
  return { id: uid(), payment_id: paymentId, invoice_id: invoiceId, amount_paisa: amount };
}

describe("invoiceViewFromMirror", () => {
  it("parses paisa strings to bigint and computes the remainder", () => {
    const view = invoiceViewFromMirror(
      invoice({ net_paisa: "350050", paid_paisa: "100000" }),
      TODAY,
    );
    expect(view.netPaisa).toBe(350050n);
    expect(view.remainderPaisa).toBe(250050n);
  });

  it("clamps overpaid remainders at zero and never flags them overdue", () => {
    const view = invoiceViewFromMirror(
      invoice({ net_paisa: "100000", paid_paisa: "150000", due_date: "2026-01-01" }),
      TODAY,
    );
    expect(view.remainderPaisa).toBe(0n);
    expect(view.overdue).toBe(false);
  });

  it("flags overdue only when a balance is outstanding past the due date", () => {
    expect(invoiceViewFromMirror(invoice({ due_date: "2026-07-10" }), TODAY).overdue).toBe(true);
    expect(invoiceViewFromMirror(invoice({ due_date: "2026-07-20" }), TODAY).overdue).toBe(false);
  });
});

describe("deriveStudentDues", () => {
  it("lists open invoices in allocation order (oldest due first) with the total", () => {
    const june = invoice({ period: "2026-06-01", due_date: "2026-06-10", net_paisa: "300000" });
    const july = invoice({ period: "2026-07-01", due_date: "2026-07-10", net_paisa: "500000" });
    const paid = invoice({ status: "paid", net_paisa: "500000", paid_paisa: "500000" });
    const cancelled = invoice({ status: "cancelled" });
    const dues = deriveStudentDues({
      invoiceRows: [july, june, paid, cancelled],
      paymentRows: [],
      allocationRows: [],
      today: TODAY,
    });
    expect(dues.openInvoices.map((row) => row.id)).toEqual([june.id, july.id]);
    expect(dues.totalDuePaisa).toBe(800000n);
    expect(dues.openInvoices[0]?.overdue).toBe(true);
  });

  it("derives credit as confirmed payments minus allocations (02 §6.7)", () => {
    const inv = invoice({ net_paisa: "300000", paid_paisa: "300000", status: "paid" });
    const pay = payment({ amount_paisa: "500000" });
    const dues = deriveStudentDues({
      invoiceRows: [inv],
      paymentRows: [pay],
      allocationRows: [allocation(pay.id, inv.id, "300000")],
      today: TODAY,
    });
    expect(dues.creditPaisa).toBe(200000n);
    expect(dues.totalDuePaisa).toBe(0n);
  });

  it("excludes held and voided payments from credit and surfaces held separately", () => {
    const held = payment({ status: "held", held_reason: "FEE_POSSIBLE_DUPLICATE" });
    const voided = payment({ status: "voided" });
    const dues = deriveStudentDues({
      invoiceRows: [],
      paymentRows: [held, voided],
      allocationRows: [],
      today: TODAY,
    });
    expect(dues.creditPaisa).toBe(0n);
    expect(dues.heldPayments.map((row) => row.id)).toEqual([held.id]);
  });

  it("counts locally-pending captures so the same device cannot double-collect", () => {
    const pendingPayment = payment({ _pending: true });
    const dues = deriveStudentDues({
      invoiceRows: [],
      paymentRows: [pendingPayment],
      allocationRows: [],
      today: TODAY,
    });
    expect(dues.unsyncedPayments).toHaveLength(1);
    // Optimistic rows are status 'confirmed' → they already count as paid.
    expect(dues.creditPaisa).toBe(500000n);
  });
});

describe("buildLedgerStatement", () => {
  it("runs a chronological balance: invoices debit, confirmed payments credit", () => {
    // paid_paisa is denormalized in the same tx as the allocation (08 §1.6).
    const inv = invoice({
      created_at: "2026-07-01T00:00:00.000Z",
      net_paisa: "500000",
      paid_paisa: "200000",
      status: "partially_paid",
    });
    const pay = payment({ collected_at: "2026-07-12T09:00:00.000Z", amount_paisa: "200000" });
    const ledger = buildLedgerStatement({
      invoiceRows: [inv],
      paymentRows: [pay],
      allocationRows: [allocation(pay.id, inv.id, "200000")],
      today: TODAY,
      timezone: TZ,
    });
    expect(ledger.lines.map((line) => line.kind)).toEqual(["invoice", "payment"]);
    expect(ledger.lines[0]?.balancePaisa).toBe(500000n);
    expect(ledger.lines[1]?.balancePaisa).toBe(300000n);
    expect(ledger.totalBilledPaisa).toBe(500000n);
    expect(ledger.totalPaidPaisa).toBe(200000n);
    expect(ledger.outstandingPaisa).toBe(300000n);
    expect(ledger.creditPaisa).toBe(0n);
  });

  it("keeps voided payments listed (struck) with zero balance effect", () => {
    const inv = invoice({ net_paisa: "500000" });
    const voided = payment({ status: "voided", receipt_no: "RCP-000001" });
    const ledger = buildLedgerStatement({
      invoiceRows: [inv],
      paymentRows: [voided],
      allocationRows: [],
      today: TODAY,
      timezone: TZ,
    });
    const voidLine = ledger.lines.find((line) => line.paymentId === voided.id);
    expect(voidLine?.voided).toBe(true);
    expect(voidLine?.refNo).toBe("RCP-000001"); // receipt RETAINED (ADR-6)
    expect(voidLine?.balancePaisa).toBe(500000n);
    expect(ledger.totalPaidPaisa).toBe(0n);
  });

  it("lists held payments without moving the balance (no allocation, sync §6 G1)", () => {
    const held = payment({ status: "held" });
    const ledger = buildLedgerStatement({
      invoiceRows: [invoice({ net_paisa: "100000" })],
      paymentRows: [held],
      allocationRows: [],
      today: TODAY,
      timezone: TZ,
    });
    const heldLine = ledger.lines.find((line) => line.paymentId === held.id);
    expect(heldLine?.held).toBe(true);
    expect(ledger.lines.at(-1)?.balancePaisa).toBe(100000n);
  });

  it("excludes cancelled invoices and closes with the separate credit line", () => {
    const cancelled = invoice({ status: "cancelled" });
    const pay = payment({ amount_paisa: "150000" });
    const ledger = buildLedgerStatement({
      invoiceRows: [cancelled],
      paymentRows: [pay],
      allocationRows: [],
      today: TODAY,
      timezone: TZ,
    });
    expect(ledger.lines.some((line) => line.invoiceId === cancelled.id)).toBe(false);
    expect(ledger.totalBilledPaisa).toBe(0n);
    // Advance credit is separate — never netted into the running balance.
    expect(ledger.creditPaisa).toBe(150000n);
    expect(ledger.outstandingPaisa).toBe(0n);
  });

  it("labels periods for humans and ad-hoc invoices distinctly", () => {
    const monthly = invoice({ period: "2026-07-01" });
    const adHoc = invoice({ period: null });
    const ledger = buildLedgerStatement({
      invoiceRows: [monthly, adHoc],
      paymentRows: [],
      allocationRows: [],
      today: TODAY,
      timezone: TZ,
    });
    const labels = ledger.lines.map((line) => line.label);
    expect(labels).toContain("July 2026 dues");
    expect(labels).toContain("Ad-hoc charges");
  });
});

describe("paymentViewFromMirror", () => {
  it("prefers the official receipt number and falls back to the provisional", () => {
    expect(
      paymentViewFromMirror(payment({ receipt_no: "RCP-000042" })).displayNo,
    ).toBe("RCP-000042");
    expect(paymentViewFromMirror(payment()).displayNo).toBe("PRV-K7QX-000001");
  });
});

describe("matchStudents", () => {
  const students: SearchableStudent[] = [
    { id: "1", name: "Ali Raza", fatherName: "Hassan Raza", admissionNo: "ADM-0001", phoneLast4: "4567", classLabel: "6 · A", status: "active" },
    { id: "2", name: "Alina Khan", fatherName: "Imran Khan", admissionNo: "ADM-0002", phoneLast4: "8899", classLabel: "7 · B", status: "inactive" },
    { id: "3", name: "Bilal Ahmed", fatherName: "Rashid Ahmed", admissionNo: "PRV-X-1", phoneLast4: "1234", classLabel: "6 · A", status: "active" },
  ];

  it("matches name substring, admission prefix, father name and phone digits", () => {
    expect(matchStudents(students, "ali").map((s) => s.id)).toEqual(["1", "2"]);
    expect(matchStudents(students, "adm-0002").map((s) => s.id)).toEqual(["2"]);
    expect(matchStudents(students, "rashid").map((s) => s.id)).toEqual(["3"]);
    expect(matchStudents(students, "4567").map((s) => s.id)).toEqual(["1"]);
  });

  it("ranks active students first and returns nothing for a blank query", () => {
    const hits = matchStudents(students, "a");
    expect(hits[0]?.status).toBe("active");
    expect(matchStudents(students, "  ")).toEqual([]);
  });
});
