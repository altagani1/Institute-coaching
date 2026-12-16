// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { ReceiptData } from "@/features/fees/schemas/receipt";

import { ReceiptLayout } from "./receipt-layout";

/**
 * Provisional → official receipt rendering (sync §6.2, 08 §1.7): the same
 * layout serves the offline slip, the post-sync reprint and the voided
 * reprint — content parity with the server PDF is guaranteed by the shared
 * ReceiptData model.
 */

function data(overrides: Partial<ReceiptData> = {}): ReceiptData {
  return {
    instituteName: "Al-Noor Academy",
    timezone: "Asia/Karachi",
    provisionalNo: "PRV-K7QX-000007",
    status: "confirmed",
    collectedAt: "2026-07-12T09:00:00.000Z",
    method: "cash",
    amountPaisa: 350000n,
    studentName: "Ali Raza",
    admissionNo: "ADM-0001",
    allocations: [
      { invoiceNo: "INV-000123", periodLabel: "July 2026 dues", amountPaisa: 350000n },
    ],
    creditRemainderPaisa: 0n,
    balanceAfterPaisa: 0n,
    balanceAsOfLastSync: true,
    ...overrides,
  };
}

describe("ReceiptLayout", () => {
  it("renders the provisional slip: PRV number, watermark and sync footer", () => {
    render(<ReceiptLayout data={data()} paymentId="p1" />);
    expect(screen.getByText("PRV-K7QX-000007")).toBeDefined();
    expect(screen.getByText(/^provisional$/i)).toBeDefined();
    expect(
      screen.getByText(/official number issues on sync/i),
    ).toBeDefined();
    expect(screen.getByText(/payment ref: p1/i)).toBeDefined();
  });

  it("shows the official number after sync, provisional kept as alias", () => {
    render(<ReceiptLayout data={data({ receiptNo: "RCP-000891" })} />);
    expect(screen.getByText("RCP-000891")).toBeDefined();
    expect(screen.getByText("Provisional alias")).toBeDefined();
    expect(screen.getByText("PRV-K7QX-000007")).toBeDefined();
    expect(screen.queryByText(/official number issues on sync/i)).toBeNull();
  });

  it("stamps voided reprints with the reason (receipt number retained)", () => {
    render(
      <ReceiptLayout
        data={data({
          receiptNo: "RCP-000891",
          status: "voided",
          voidReason: "Duplicate entry",
        })}
      />,
    );
    expect(screen.getByText("Voided")).toBeDefined();
    expect(screen.getByText(/VOIDED — Duplicate entry/)).toBeDefined();
    expect(screen.getByText("RCP-000891")).toBeDefined();
  });

  it("prints the advance-credit remainder as its own line", () => {
    render(
      <ReceiptLayout
        data={data({ creditRemainderPaisa: 50000n, allocations: [] })}
      />,
    );
    expect(screen.getByText(/advance credit \(unallocated\)/i)).toBeDefined();
    expect(screen.getByText("Rs 500.00")).toBeDefined();
  });
});
