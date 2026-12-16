import { describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import { birthdayMonthDays } from "@/server/jobs/birthday-digest";

describe("birthdayMonthDays (07 §6.3 Feb-29 → Feb-28 rule)", () => {
  it("plain days match themselves only", () => {
    expect(birthdayMonthDays(asCivilDate("2026-07-27"))).toEqual([
      { month: 7, day: 27 },
    ]);
  });

  it("Feb-28 of a NON-leap year also celebrates Feb-29 birthdays", () => {
    expect(birthdayMonthDays(asCivilDate("2026-02-28"))).toEqual([
      { month: 2, day: 28 },
      { month: 2, day: 29 },
    ]);
  });

  it("Feb-28 of a leap year does NOT (Feb-29 exists)", () => {
    expect(birthdayMonthDays(asCivilDate("2028-02-28"))).toEqual([
      { month: 2, day: 28 },
    ]);
    expect(birthdayMonthDays(asCivilDate("2028-02-29"))).toEqual([
      { month: 2, day: 29 },
    ]);
  });
});
