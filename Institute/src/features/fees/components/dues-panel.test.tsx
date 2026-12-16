// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { StudentDues, InvoiceView } from "@/features/fees/dues-core";

import { DuesPanel } from "./dues-panel";

/** Dues panel rendering + the invoice-pin interaction (08 §1.6). */

function invoice(overrides: Partial<InvoiceView> = {}): InvoiceView {
  return {
    id: "inv-1",
    invoiceNo: "INV-000123",
    period: "2026-07-01",
    dueDate: "2026-07-10",
    grossPaisa: 500000n,
    discountPaisa: 0n,
    finePaisa: 0n,
    netPaisa: 500000n,
    paidPaisa: 0n,
    remainderPaisa: 500000n,
    status: "issued",
    overdue: false,
    createdAt: "2026-07-01T00:00:00.000Z",
    pending: false,
    ...overrides,
  };
}

function dues(overrides: Partial<StudentDues> = {}): StudentDues {
  return {
    openInvoices: [invoice()],
    totalDuePaisa: 500000n,
    creditPaisa: 0n,
    heldPayments: [],
    unsyncedPayments: [],
    ...overrides,
  };
}

describe("DuesPanel", () => {
  it("shows open invoices with remainder, fine detail and the total due", () => {
    render(
      <DuesPanel
        dues={dues({
          openInvoices: [
            invoice({ finePaisa: 20000n, netPaisa: 520000n, remainderPaisa: 520000n, overdue: true }),
          ],
          totalDuePaisa: 520000n,
        })}
        timezone="Asia/Karachi"
        pinnedInvoiceId={undefined}
        onPinInvoice={() => {}}
      />,
    );
    expect(screen.getByText("July 2026 dues")).toBeDefined();
    expect(screen.getByText("Overdue")).toBeDefined();
    expect(screen.getByText(/incl\. fine/)).toBeDefined();
    expect(screen.getByTestId("total-due").textContent).toBe("Rs 5,200.00");
  });

  it("displays advance credit separately, never netted into the total", () => {
    render(
      <DuesPanel
        dues={dues({ creditPaisa: 100000n })}
        timezone="Asia/Karachi"
        pinnedInvoiceId={undefined}
        onPinInvoice={() => {}}
      />,
    );
    expect(screen.getByText(/advance credit available/i)).toBeDefined();
    // Total due stays the raw sum of remainders.
    expect(screen.getByTestId("total-due").textContent).toBe("Rs 5,000.00");
  });

  it("pins an invoice on click and unpins on the second click", async () => {
    const user = userEvent.setup();
    const onPinInvoice = vi.fn();
    const { rerender } = render(
      <DuesPanel
        dues={dues()}
        timezone="Asia/Karachi"
        pinnedInvoiceId={undefined}
        onPinInvoice={onPinInvoice}
      />,
    );
    await user.click(screen.getByRole("button", { pressed: false }));
    expect(onPinInvoice).toHaveBeenLastCalledWith("inv-1");
    rerender(
      <DuesPanel
        dues={dues()}
        timezone="Asia/Karachi"
        pinnedInvoiceId="inv-1"
        onPinInvoice={onPinInvoice}
      />,
    );
    expect(screen.getByText(/pay first/i)).toBeDefined();
    await user.click(screen.getByRole("button", { pressed: true }));
    expect(onPinInvoice).toHaveBeenLastCalledWith(undefined);
  });

  it("offers the advance-credit path when no invoices are open", () => {
    render(
      <DuesPanel
        dues={dues({ openInvoices: [], totalDuePaisa: 0n })}
        timezone="Asia/Karachi"
        pinnedInvoiceId={undefined}
        onPinInvoice={() => {}}
      />,
    );
    expect(screen.getByText(/saved as advance credit/i)).toBeDefined();
    expect(screen.getByTestId("total-due").textContent).toBe("Rs 0.00");
  });
});
