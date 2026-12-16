// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import * as React from "react";
import { describe, expect, it, vi } from "vitest";

import { PaymentResultView } from "./payment-result";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: React.PropsWithChildren<{ href: string }>) => (
    <a href={String(href)} {...props}>
      {children}
    </a>
  ),
}));

/**
 * Post-record panel states (08 §1.7): provisional → official receipt swap
 * and the held (possible duplicate) review panel.
 */

const base = {
  amountPaisa: 350000n,
  studentName: "Ali Raza",
  onRecordAnother: () => {},
  downloadHref: "/api/v1/exports/receipts/p1",
};

describe("PaymentResultView", () => {
  it("shows the provisional slip number with the sync caveat while pending", () => {
    render(
      <PaymentResultView {...base} state="pending" displayNo="PRV-K7QX-000007" />,
    );
    expect(screen.getByText("PRV-K7QX-000007")).toBeDefined();
    expect(
      screen.getByText(/official number issues on sync/i),
    ).toBeDefined();
    expect(screen.getByText(/Rs 3,500\.00 received from Ali Raza/)).toBeDefined();
  });

  it("swaps to the official receipt number once the ack lands", () => {
    const { rerender } = render(
      <PaymentResultView {...base} state="pending" displayNo="PRV-K7QX-000007" />,
    );
    rerender(
      <PaymentResultView
        {...base}
        state="official"
        displayNo="RCP-000891"
        downloadEnabled
      />,
    );
    expect(screen.getByText("RCP-000891")).toBeDefined();
    expect(screen.queryByText(/official number issues on sync/i)).toBeNull();
    const download = screen.getByRole("link", { name: /download pdf/i });
    expect(download.getAttribute("href")).toBe("/api/v1/exports/receipts/p1");
  });

  it("disables the PDF download until the receipt is official", () => {
    render(
      <PaymentResultView
        {...base}
        state="pending"
        displayNo="PRV-K7QX-000007"
        downloadEnabled={false}
      />,
    );
    expect(screen.queryByRole("link", { name: /download pdf/i })).toBeNull();
  });

  it("renders the amber held panel with the review link — cash never bounces", () => {
    render(
      <PaymentResultView {...base} state="held" displayNo="PRV-K7QX-000008" />,
    );
    expect(screen.getByText(/payment held for review/i)).toBeDefined();
    expect(screen.getByText(/nothing is lost/i)).toBeDefined();
    const link = screen.getByRole("link", { name: /review held payments/i });
    expect(link.getAttribute("href")).toBe("/fees/held");
    // No receipt affordances on a held payment (never numbered yet).
    expect(screen.queryByRole("link", { name: /download pdf/i })).toBeNull();
  });

  it("keeps the flow keyboard-first: Record another is focused for Enter", async () => {
    const user = userEvent.setup();
    const onRecordAnother = vi.fn();
    render(
      <PaymentResultView
        {...base}
        state="official"
        displayNo="RCP-000891"
        onRecordAnother={onRecordAnother}
      />,
    );
    const button = screen.getByRole("button", { name: /record another/i });
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
    expect(onRecordAnother).toHaveBeenCalledTimes(1);
  });
});
