import { describe, expect, it } from "vitest";

import {
  applyEntryMerge,
  attendancePercentage,
  isEnrollmentActiveOn,
  MarkSheetArgsSchema,
  planEntryMerge,
  validateMarkWindow,
  type ExistingEntryState,
  type IncomingEntry,
} from "@/lib/attendance";
import { asCivilDate } from "@/lib/dates";
import { encodeHlc } from "@/lib/hlc";

const KHI = "Asia/Karachi";

/** 2026-07-26 12:00 Asia/Karachi (UTC+5) as epoch millis. */
const CAPTURE_NOON = Date.parse("2026-07-26T07:00:00.000Z");

function hlcAt(physical: number, device = "AAAA"): string {
  return encodeHlc({ physical, logical: 0, deviceId: device });
}

/* -------------------------------------------------------------------------- *
 * Backdate window (07 §5.7)
 * -------------------------------------------------------------------------- */

describe("validateMarkWindow", () => {
  const base = {
    captureMs: CAPTURE_NOON,
    timeZone: KHI,
    backdateLimitDays: 3,
    isAdmin: false,
  };

  it("accepts today and every day inside the backdate limit", () => {
    for (const date of ["2026-07-26", "2026-07-25", "2026-07-24", "2026-07-23"]) {
      expect(validateMarkWindow({ ...base, date: asCivilDate(date) })).toEqual({
        ok: true,
      });
    }
  });

  it("rejects future dates with ATT_FUTURE_DATE — always, even for admins", () => {
    const date = asCivilDate("2026-07-27");
    expect(validateMarkWindow({ ...base, date })).toMatchObject({
      ok: false,
      code: "ATT_FUTURE_DATE",
    });
    expect(validateMarkWindow({ ...base, date, isAdmin: true })).toMatchObject({
      ok: false,
      code: "ATT_FUTURE_DATE",
    });
  });

  it("rejects past the limit with ATT_BACKDATE_LIMIT for non-admins", () => {
    expect(
      validateMarkWindow({ ...base, date: asCivilDate("2026-07-22") }),
    ).toMatchObject({ ok: false, code: "ATT_BACKDATE_LIMIT" });
  });

  it("the window is civil-day based in the INSTITUTE timezone, not UTC", () => {
    // 2026-07-26 02:00 Asia/Karachi is 2026-07-25 21:00 UTC — capture "day"
    // must be the 26th, so the 23rd is still inside a 3-day window.
    const captureEarly = Date.parse("2026-07-25T21:00:00.000Z");
    expect(
      validateMarkWindow({
        ...base,
        captureMs: captureEarly,
        date: asCivilDate("2026-07-23"),
      }),
    ).toEqual({ ok: true });
    expect(
      validateMarkWindow({
        ...base,
        captureMs: captureEarly,
        date: asCivilDate("2026-07-22"),
      }),
    ).toMatchObject({ ok: false, code: "ATT_BACKDATE_LIMIT" });
  });

  it("admins may backdate to the session start and no further", () => {
    const admin = { ...base, isAdmin: true, sessionStart: asCivilDate("2026-04-01") };
    expect(
      validateMarkWindow({ ...admin, date: asCivilDate("2026-04-01") }),
    ).toEqual({ ok: true });
    expect(
      validateMarkWindow({ ...admin, date: asCivilDate("2026-03-31") }),
    ).toMatchObject({ ok: false, code: "ATT_BACKDATE_LIMIT" });
    // No session bound provided → unrestricted backdating for admins.
    expect(
      validateMarkWindow({ ...base, isAdmin: true, date: asCivilDate("2020-01-01") }),
    ).toEqual({ ok: true });
  });

  it("capture time is what matters — a sheet marked on the 26th validates on the 26th even if pushed later (offline nuance)", () => {
    // The handler passes the mutation's HLC capture time, so this is the
    // same call whether the push happens on the 26th or the 30th.
    expect(
      validateMarkWindow({ ...base, date: asCivilDate("2026-07-26") }),
    ).toEqual({ ok: true });
  });

  it("a zero/negative limit still allows same-day marking", () => {
    expect(
      validateMarkWindow({
        ...base,
        backdateLimitDays: 0,
        date: asCivilDate("2026-07-26"),
      }),
    ).toEqual({ ok: true });
    expect(
      validateMarkWindow({
        ...base,
        backdateLimitDays: 0,
        date: asCivilDate("2026-07-25"),
      }),
    ).toMatchObject({ ok: false, code: "ATT_BACKDATE_LIMIT" });
  });
});

/* -------------------------------------------------------------------------- *
 * Roster rule (07 §5.3/§5.7)
 * -------------------------------------------------------------------------- */

describe("isEnrollmentActiveOn", () => {
  const d = asCivilDate("2026-07-26");

  it("active enrollment inside its window is on the roster", () => {
    expect(
      isEnrollmentActiveOn(
        { status: "active", enrolled_on: "2026-04-01", ended_on: null },
        d,
      ),
    ).toBe(true);
  });

  it("a student enrolled on the 15th does not appear on the 10th's register", () => {
    expect(
      isEnrollmentActiveOn(
        { status: "active", enrolled_on: "2026-07-15", ended_on: null },
        asCivilDate("2026-07-10"),
      ),
    ).toBe(false);
  });

  it("withdrawal ends presence from ended_on + 1 (still counted ON ended_on)", () => {
    const enrollment = {
      status: "withdrawn",
      enrolled_on: "2026-04-01",
      ended_on: "2026-07-26",
    };
    expect(isEnrollmentActiveOn(enrollment, asCivilDate("2026-07-26"))).toBe(true);
    expect(isEnrollmentActiveOn(enrollment, asCivilDate("2026-07-27"))).toBe(false);
  });

  it("an ended status without an end date is not active", () => {
    expect(
      isEnrollmentActiveOn(
        { status: "struck_off", enrolled_on: "2026-04-01", ended_on: null },
        d,
      ),
    ).toBe(false);
  });

  it("malformed dates read as inactive, never as guessed testimony", () => {
    expect(
      isEnrollmentActiveOn({ status: "active", enrolled_on: "garbage" }, d),
    ).toBe(false);
    expect(
      isEnrollmentActiveOn(
        { status: "active", enrolled_on: "2026-04-01", ended_on: "07/26/2026" },
        d,
      ),
    ).toBe(false);
  });
});

/* -------------------------------------------------------------------------- *
 * Wire args schema (ADR-9 boundary)
 * -------------------------------------------------------------------------- */

describe("MarkSheetArgsSchema", () => {
  const S1 = "01980000-0000-7000-8000-000000000001";
  const S2 = "01980000-0000-7000-8000-000000000002";
  const E1 = "01980000-0000-7000-8000-0000000000e1";
  const E2 = "01980000-0000-7000-8000-0000000000e2";
  const triple = {
    classId: "01980000-0000-7000-8000-00000000000c",
    sectionId: "01980000-0000-7000-8000-00000000000d",
    batchId: "01980000-0000-7000-8000-00000000000b",
  };
  const studentSheet = {
    sheetType: "student" as const,
    sheetId: "01980000-0000-7000-8000-00000000000f",
    ...triple,
    date: "2026-07-26",
    entries: [{ entryId: E1, studentId: S1, status: "absent" as const }],
  };

  it("accepts a valid student sheet (and an empty exception set)", () => {
    expect(MarkSheetArgsSchema.safeParse(studentSheet).success).toBe(true);
    expect(
      MarkSheetArgsSchema.safeParse({ ...studentSheet, entries: [] }).success,
    ).toBe(true);
  });

  it("student sheets require the triple; teacher sheets forbid it (chk scope)", () => {
    const { classId: _c, ...withoutClass } = studentSheet;
    expect(MarkSheetArgsSchema.safeParse(withoutClass).success).toBe(false);
    expect(
      MarkSheetArgsSchema.safeParse({
        ...studentSheet,
        sheetType: "teacher",
        entries: [],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate subjects and mixed/missing subject refs", () => {
    expect(
      MarkSheetArgsSchema.safeParse({
        ...studentSheet,
        entries: [
          { entryId: E1, studentId: S1, status: "absent" },
          { entryId: E2, studentId: S1, status: "late" },
        ],
      }).success,
    ).toBe(false);
    expect(
      MarkSheetArgsSchema.safeParse({
        ...studentSheet,
        entries: [{ entryId: E1, studentId: S1, teacherId: S2, status: "absent" }],
      }).success,
    ).toBe(false);
    expect(
      MarkSheetArgsSchema.safeParse({
        ...studentSheet,
        entries: [{ entryId: E1, teacherId: S2, status: "absent" }],
      }).success,
    ).toBe(false);
  });
});

/* -------------------------------------------------------------------------- *
 * Merge decisions (unit level; properties live in merge.property.test.ts)
 * -------------------------------------------------------------------------- */

describe("planEntryMerge", () => {
  const existing = new Map<string, ExistingEntryState>([
    [
      "S3",
      { id: "e-s3", status: "absent", remarks: null, approvalStatus: null, hlc: hlcAt(1_000) },
    ],
  ]);
  const incoming = (status: IncomingEntry["status"]): IncomingEntry[] => [
    { entryId: "new-1", subjectId: "S3", status, remarks: null, approvalStatus: null },
    { entryId: "new-2", subjectId: "S17", status: "late", remarks: null, approvalStatus: null },
  ];

  it("unions new subjects and LWW-updates newer overlaps (keeping row identity)", () => {
    const decisions = planEntryMerge(existing, incoming("leave"), hlcAt(2_000, "BBBB"));
    expect(decisions).toEqual([
      expect.objectContaining({ kind: "update", id: "e-s3" }),
      expect.objectContaining({ kind: "insert" }),
    ]);
  });

  it("drops stale overlaps, reporting the archived loser (incoming)", () => {
    const decisions = planEntryMerge(existing, incoming("leave"), hlcAt(500, "BBBB"));
    expect(decisions[0]).toMatchObject({
      kind: "stale",
      id: "e-s3",
      winningHlc: hlcAt(1_000),
    });
  });

  it("equal HLC is a replayed write — noop, no conflict", () => {
    const decisions = planEntryMerge(existing, incoming("leave"), hlcAt(1_000));
    expect(decisions[0]).toMatchObject({ kind: "noop", id: "e-s3" });
  });

  it("an explicit present override with a later HLC WINS (corrections propagate)", () => {
    const next = applyEntryMerge(
      existing,
      [
        {
          entryId: "override-1",
          subjectId: "S3",
          status: "present",
          remarks: null,
          approvalStatus: null,
        },
      ],
      hlcAt(3_000, "BBBB"),
    );
    expect(next.get("S3")).toMatchObject({ id: "e-s3", status: "present" });
  });
});

/* -------------------------------------------------------------------------- *
 * Percentage formula (07 §5.7 — binding)
 * -------------------------------------------------------------------------- */

describe("attendancePercentage", () => {
  it("implements (present + late + 0.5·half_day) / (school_days − leave)", () => {
    expect(
      attendancePercentage({ present: 18, absent: 2, late: 1, leave: 1, half_day: 2 }),
    ).toBeCloseTo(((18 + 1 + 1) / (24 - 1)) * 100, 10);
  });

  it("late counts fully present; leave is excused from the denominator", () => {
    expect(
      attendancePercentage({ present: 0, absent: 0, late: 5, leave: 0, half_day: 0 }),
    ).toBe(100);
    expect(
      attendancePercentage({ present: 4, absent: 0, late: 0, leave: 6, half_day: 0 }),
    ).toBe(100);
  });

  it("no school days (or all-leave) → null, never NaN/Infinity (no sheet ⇒ no data)", () => {
    expect(attendancePercentage({ present: 0, absent: 0, late: 0, leave: 0, half_day: 0 })).toBeNull();
    expect(attendancePercentage({ present: 0, absent: 0, late: 0, leave: 3, half_day: 0 })).toBeNull();
  });
});
