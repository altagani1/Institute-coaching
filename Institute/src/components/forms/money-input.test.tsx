// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import * as React from "react";
import { describe, expect, it } from "vitest";

import {
  displayToPaisaString,
  MoneyInput,
  paisaStringToDisplay,
} from "@/components/forms/money-input";

describe("paisa string ↔ display round-trip (ADR-7)", () => {
  it("formats paisa strings as rupee text", () => {
    expect(paisaStringToDisplay("350000")).toBe("3,500");
    expect(paisaStringToDisplay("123456")).toBe("1,234.56");
    expect(paisaStringToDisplay("50")).toBe("0.50");
    expect(paisaStringToDisplay("")).toBe("");
  });

  it("parses rupee text into paisa strings", () => {
    expect(displayToPaisaString("3,500")).toBe("350000");
    expect(displayToPaisaString("1234.56")).toBe("123456");
    expect(displayToPaisaString("Rs 1,234.5")).toBe("123450");
    expect(displayToPaisaString("")).toBe("");
    expect(displayToPaisaString("abc")).toBe("");
    expect(displayToPaisaString("1.234")).toBe(""); // >2 decimal places
  });

  it("round-trips display → paisa → display", () => {
    for (const paisa of ["350000", "123456", "50", "999999999"]) {
      expect(displayToPaisaString(paisaStringToDisplay(paisa))).toBe(paisa);
    }
  });
});

function Harness({ onChange }: { onChange: (value: string) => void }) {
  const [value, setValue] = React.useState("");
  return (
    <MoneyInput
      aria-label="Amount"
      value={value}
      onValueChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

describe("MoneyInput", () => {
  it("emits paisa strings while the user types rupees, and tidies on blur", async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    render(<Harness onChange={(value) => seen.push(value)} />);
    const input = screen.getByLabelText("Amount");

    await user.type(input, "3500.5");
    expect(seen.at(-1)).toBe("350050");

    await user.tab(); // blur → display tidies to grouped 2-dp form
    expect((input as HTMLInputElement).value).toBe("3,500.50");
  });

  it("renders a provided value and clears to empty string", async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    render(<Harness onChange={(value) => seen.push(value)} />);
    const input = screen.getByLabelText("Amount");

    await user.type(input, "100");
    expect(seen.at(-1)).toBe("10000");
    await user.clear(input);
    expect(seen.at(-1)).toBe("");
  });
});
