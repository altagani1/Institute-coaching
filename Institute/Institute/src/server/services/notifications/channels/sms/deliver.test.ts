import { describe, expect, it } from "vitest";

import {
  inQuietHours,
  quietHoursResumeAt,
} from "@/server/services/notifications/channels/sms/deliver";

/**
 * Quiet-hours math (09 §4.3: no SMS 21:00–08:00 institute-local; sends are
 * RE-SCHEDULED to the window edge, never skipped). Pure helpers with fixed
 * clocks; the reschedule write is covered by the integration suite.
 */

describe("inQuietHours", () => {
  it("wrapped window 21→8 covers late evening and small hours", () => {
    expect(inQuietHours(21, 21, 8)).toBe(true);
    expect(inQuietHours(23, 21, 8)).toBe(true);
    expect(inQuietHours(3, 21, 8)).toBe(true);
    expect(inQuietHours(7, 21, 8)).toBe(true);
    expect(inQuietHours(8, 21, 8)).toBe(false);
    expect(inQuietHours(12, 21, 8)).toBe(false);
    expect(inQuietHours(20, 21, 8)).toBe(false);
  });

  it("non-wrapped window 13→15 behaves as a plain interval", () => {
    expect(inQuietHours(13, 13, 15)).toBe(true);
    expect(inQuietHours(14, 13, 15)).toBe(true);
    expect(inQuietHours(15, 13, 15)).toBe(false);
  });

  it("degenerate start == end means no window", () => {
    expect(inQuietHours(21, 9, 9)).toBe(false);
  });
});

describe("quietHoursResumeAt (Asia/Karachi, UTC+5)", () => {
  it("evening send resumes TOMORROW 08:00 local (03:00 UTC)", () => {
    // 2026-07-27 22:30 PKT = 17:30 UTC.
    const now = new Date("2026-07-27T17:30:00.000Z");
    const resume = quietHoursResumeAt(now, "Asia/Karachi", 21, 8);
    expect(resume.toISOString()).toBe("2026-07-28T03:00:00.000Z");
  });

  it("small-hours send resumes TODAY 08:00 local", () => {
    // 2026-07-28 05:00 PKT = 2026-07-28 00:00 UTC.
    const now = new Date("2026-07-28T00:00:00.000Z");
    const resume = quietHoursResumeAt(now, "Asia/Karachi", 21, 8);
    expect(resume.toISOString()).toBe("2026-07-28T03:00:00.000Z");
  });
});
