import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addDaysCivil,
  asCivilDate,
  compareCivil,
  formatCivil,
  isValidCivilDate,
  monthRange,
  toCivilDate,
  todayInZone,
  type CivilDate,
} from "@/lib/dates";

const civil = asCivilDate;

afterEach(() => {
  vi.useRealTimers();
});

describe("isValidCivilDate / asCivilDate", () => {
  it("accepts real calendar days", () => {
    expect(isValidCivilDate("2026-07-26")).toBe(true);
    expect(isValidCivilDate("2024-02-29")).toBe(true); // leap year
    expect(isValidCivilDate("2000-02-29")).toBe(true); // 400-year leap
    expect(isValidCivilDate("2026-12-31")).toBe(true);
    expect(isValidCivilDate("0001-01-01")).toBe(true);
  });

  it("rejects impossible days and malformed strings", () => {
    expect(isValidCivilDate("2026-02-29")).toBe(false); // not a leap year
    expect(isValidCivilDate("1900-02-29")).toBe(false); // 100-year non-leap
    expect(isValidCivilDate("2026-04-31")).toBe(false);
    expect(isValidCivilDate("2026-00-10")).toBe(false);
    expect(isValidCivilDate("2026-13-01")).toBe(false);
    expect(isValidCivilDate("2026-01-00")).toBe(false);
    expect(isValidCivilDate("2026-01-32")).toBe(false);
    expect(isValidCivilDate("2026-1-01")).toBe(false);
    expect(isValidCivilDate("26-01-2026")).toBe(false);
    expect(isValidCivilDate("2026-07-26T00:00:00Z")).toBe(false);
    expect(isValidCivilDate("")).toBe(false);
  });

  it("asCivilDate throws on invalid input", () => {
    expect(() => asCivilDate("2026-02-30")).toThrow(RangeError);
    expect(asCivilDate("2026-02-28")).toBe("2026-02-28");
  });
});

describe("toCivilDate / todayInZone", () => {
  it("resolves the calendar day in the given zone, not UTC", () => {
    // 20:00 UTC = 01:00 next day in Asia/Karachi (UTC+5)
    const instant = new Date("2026-01-01T20:00:00Z");
    expect(toCivilDate(instant, "Asia/Karachi")).toBe("2026-01-02");
    expect(toCivilDate(instant, "UTC")).toBe("2026-01-01");
    // 02:00 UTC on the 1st is still New Year's Eve in New York (UTC-5)
    const early = new Date("2026-01-01T02:00:00Z");
    expect(toCivilDate(early, "America/New_York")).toBe("2025-12-31");
  });

  it("todayInZone uses the current instant", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-26T21:30:00Z")); // 02:30 on the 27th in PK
    expect(todayInZone("Asia/Karachi")).toBe("2026-07-27");
    expect(todayInZone("UTC")).toBe("2026-07-26");
  });

  it("throws on invalid zones and invalid dates", () => {
    expect(() => toCivilDate(new Date(), "Not/AZone")).toThrow(RangeError);
    expect(() => toCivilDate(new Date(Number.NaN), "UTC")).toThrow(RangeError);
  });
});

describe("monthRange", () => {
  it("returns the first and last day of the month", () => {
    expect(monthRange(civil("2026-07-26"))).toEqual({
      start: "2026-07-01",
      end: "2026-07-31",
    });
    expect(monthRange(civil("2024-02-10"))).toEqual({
      start: "2024-02-01",
      end: "2024-02-29",
    });
    expect(monthRange(civil("2026-02-01"))).toEqual({
      start: "2026-02-01",
      end: "2026-02-28",
    });
  });
});

describe("addDaysCivil", () => {
  it("crosses month and year boundaries", () => {
    expect(addDaysCivil(civil("2026-07-31"), 1)).toBe("2026-08-01");
    expect(addDaysCivil(civil("2026-12-31"), 1)).toBe("2027-01-01");
    expect(addDaysCivil(civil("2026-01-01"), -1)).toBe("2025-12-31");
    expect(addDaysCivil(civil("2024-02-28"), 1)).toBe("2024-02-29");
    expect(addDaysCivil(civil("2026-02-28"), 1)).toBe("2026-03-01");
    expect(addDaysCivil(civil("2026-07-26"), 0)).toBe("2026-07-26");
    expect(addDaysCivil(civil("2026-07-26"), 365)).toBe("2027-07-26");
  });

  it("rejects non-integer day counts and forged civil dates", () => {
    expect(() => addDaysCivil(civil("2026-07-26"), 1.5)).toThrow(TypeError);
    expect(() => addDaysCivil("2026-02-30" as CivilDate, 1)).toThrow(RangeError);
  });
});

describe("compareCivil", () => {
  it("orders chronologically", () => {
    expect(compareCivil(civil("2026-07-25"), civil("2026-07-26"))).toBe(-1);
    expect(compareCivil(civil("2026-07-26"), civil("2026-07-26"))).toBe(0);
    expect(compareCivil(civil("2027-01-01"), civil("2026-12-31"))).toBe(1);
  });

  it("works as an Array#sort comparator", () => {
    const dates = ["2026-12-01", "2024-02-29", "2026-01-15"].map(civil);
    expect([...dates].sort(compareCivil)).toEqual([
      "2024-02-29",
      "2026-01-15",
      "2026-12-01",
    ]);
  });
});

describe("formatCivil", () => {
  it("formats via Intl without shifting the day", () => {
    const date = civil("2026-07-26");
    expect(formatCivil(date, "short")).toBe("26/07/2026");
    expect(formatCivil(date, "medium")).toBe("26-Jul-2026");
    expect(formatCivil(date, "long")).toBe("26 July 2026");
    expect(formatCivil(date, "full")).toBe("Sunday, 26 July 2026");
  });

  it("throws on forged invalid civil dates", () => {
    expect(() => formatCivil("2026-13-01" as CivilDate, "long")).toThrow(
      RangeError,
    );
  });
});
