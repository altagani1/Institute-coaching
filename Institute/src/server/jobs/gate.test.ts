import { describe, expect, it } from "vitest";

import {
  duesGateOpen,
  lateFeesGateOpen,
  localClock,
  monthKeyToPeriod,
  monthlyCloseGateOpen,
  previousMonthKey,
} from "@/server/jobs/gate";

/**
 * Hourly timezone gating (09 §5.1, ADR-8) with FAKE CLOCKS at UTC edges:
 * Vercel Cron fires in UTC; the gates must open exactly when the INSTITUTE's
 * local clock enters the target hour — including across the midnight
 * date-line where the UTC calendar day differs from the local one.
 */

const KARACHI = "Asia/Karachi"; // UTC+05:00, no DST
const NEW_YORK = "America/New_York"; // UTC-04:00 in July (DST)

describe("localClock", () => {
  it("UTC 19:30 on Jul 31 is ALREADY Aug 1, 00:30 in Karachi", () => {
    const clock = localClock(new Date("2026-07-31T19:30:00Z"), KARACHI);
    expect(clock).toEqual({
      date: "2026-08-01",
      hour: 0,
      day: 1,
      monthKey: "2026-08",
    });
  });

  it("UTC 18:30 on Jul 31 is still Jul 31, 23:30 in Karachi", () => {
    const clock = localClock(new Date("2026-07-31T18:30:00Z"), KARACHI);
    expect(clock).toEqual({
      date: "2026-07-31",
      hour: 23,
      day: 31,
      monthKey: "2026-07",
    });
  });

  it("UTC 03:30 on Aug 1 is still Jul 31 in New York (negative offset)", () => {
    const clock = localClock(new Date("2026-08-01T03:30:00Z"), NEW_YORK);
    expect(clock).toEqual({
      date: "2026-07-31",
      hour: 23,
      day: 31,
      monthKey: "2026-07",
    });
  });

  it("midnight hour parses as 0, never 24", () => {
    expect(localClock(new Date("2026-07-31T19:00:00Z"), KARACHI).hour).toBe(0);
    expect(localClock(new Date("2026-08-01T04:00:00Z"), NEW_YORK).hour).toBe(0);
  });
});

describe("duesGateOpen — local hour 0 on billing_day (08 §1.4)", () => {
  it("opens at the 00:30 local tick on billing day 1", () => {
    const clock = localClock(new Date("2026-07-31T19:30:00Z"), KARACHI);
    expect(duesGateOpen(clock, 1)).toBe(true);
  });

  it("stays closed one UTC hour earlier (local 23:30 of the prior day)", () => {
    const clock = localClock(new Date("2026-07-31T18:30:00Z"), KARACHI);
    expect(duesGateOpen(clock, 1)).toBe(false);
  });

  it("stays closed before the billing day, opens on/after it (failed-month catch-up)", () => {
    const day4 = localClock(new Date("2026-08-03T19:30:00Z"), KARACHI); // Aug 4 local
    expect(duesGateOpen(day4, 5)).toBe(false);
    const day5 = localClock(new Date("2026-08-04T19:30:00Z"), KARACHI); // Aug 5 local
    expect(duesGateOpen(day5, 5)).toBe(true);
    const day6 = localClock(new Date("2026-08-05T19:30:00Z"), KARACHI); // re-attempt day
    expect(duesGateOpen(day6, 5)).toBe(true);
  });

  it("closed outside local hour 0 even on the billing day", () => {
    const clock = localClock(new Date("2026-08-01T05:30:00Z"), KARACHI); // 10:30 local
    expect(duesGateOpen(clock, 1)).toBe(false);
  });

  it("clamps billing_day 31 to the month's last day (30-day months still bill)", () => {
    // 2026-06-30 00:30 local Karachi.
    const clock = localClock(new Date("2026-06-29T19:30:00Z"), KARACHI);
    expect(clock.date).toBe("2026-06-30");
    expect(duesGateOpen(clock, 31)).toBe(true);
  });
});

describe("lateFeesGateOpen — local hour 1 (after dues)", () => {
  it("opens exactly in local hour 1", () => {
    expect(
      lateFeesGateOpen(localClock(new Date("2026-07-31T20:30:00Z"), KARACHI)),
    ).toBe(true);
    expect(
      lateFeesGateOpen(localClock(new Date("2026-07-31T19:30:00Z"), KARACHI)),
    ).toBe(false);
    expect(
      lateFeesGateOpen(localClock(new Date("2026-07-31T21:30:00Z"), KARACHI)),
    ).toBe(false);
  });
});

describe("monthlyCloseGateOpen — local hour 2, prior month", () => {
  it("opens in local hour 2 on ANY day (a blocked close re-attempts daily)", () => {
    expect(
      monthlyCloseGateOpen(localClock(new Date("2026-07-31T21:30:00Z"), KARACHI)),
    ).toBe(true); // Aug 1, 02:30 local
    expect(
      monthlyCloseGateOpen(localClock(new Date("2026-08-14T21:30:00Z"), KARACHI)),
    ).toBe(true); // Aug 15, 02:30 local — day 1 failed, still re-attempting
    expect(
      monthlyCloseGateOpen(localClock(new Date("2026-07-31T22:30:00Z"), KARACHI)),
    ).toBe(false);
  });
});

describe("month keys", () => {
  it("previousMonthKey handles January", () => {
    expect(previousMonthKey("2026-08")).toBe("2026-07");
    expect(previousMonthKey("2026-01")).toBe("2025-12");
  });

  it("monthKeyToPeriod yields the first-of-month civil date", () => {
    expect(monthKeyToPeriod("2026-08")).toBe("2026-08-01");
  });
});
