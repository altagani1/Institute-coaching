// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import {
  civilToLocalDate,
  DatePicker,
  localDateToCivil,
} from "@/components/forms/date-picker";
import { asCivilDate } from "@/lib/dates";

describe("civil ↔ local Date round-trip (ADR-8)", () => {
  it("round-trips civil strings through local Dates", () => {
    for (const civil of ["2026-07-26", "2028-02-29", "2026-01-01", "2026-12-31"]) {
      expect(localDateToCivil(civilToLocalDate(asCivilDate(civil)))).toBe(civil);
    }
  });

  it("uses calendar parts, not UTC parsing (no timezone day-shift)", () => {
    const date = civilToLocalDate(asCivilDate("2026-07-26"));
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(6);
    expect(date.getDate()).toBe(26);
  });
});

describe("DatePicker", () => {
  it("renders the civil value as a formatted label", () => {
    render(
      <DatePicker value="2026-07-26" onValueChange={() => undefined} />,
    );
    // formatCivil(…, 'medium') in en-PK: "26 Jul 2026"
    expect(screen.getByRole("button").textContent).toContain("2026");
    expect(screen.getByRole("button").textContent).toContain("26");
  });

  it("emits a civil 'YYYY-MM-DD' string when a day is picked", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<DatePicker value="2026-07-26" onValueChange={onValueChange} />);

    await user.click(screen.getByRole("button"));
    // react-day-picker renders day buttons; pick the 15th of the open month.
    const day = await screen.findByRole("button", { name: /15/ });
    await user.click(day);

    expect(onValueChange).toHaveBeenCalledWith("2026-07-15");
  });
});
