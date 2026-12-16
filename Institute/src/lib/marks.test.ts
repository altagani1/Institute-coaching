import { describe, expect, it } from "vitest";

import { encodeHlc } from "@/lib/hlc";
import {
  applyCellMerge,
  EnterMarksArgsSchema,
  isStudentEnrolledInSubject,
  MarkCellArgSchema,
  percentBp,
  planCellMerge,
  rankStandardCompetition,
  resolveGradeBand,
  validateCellBounds,
  validateGradeBands,
  type ExistingCellState,
  type GradeBand,
  type IncomingCell,
} from "@/lib/marks";

/**
 * Marks domain-core units (08 §6): wire-schema invariants (absent XOR
 * marks), HALF-UP basis points, band resolution at the seeded 8000bp edge,
 * standard competition ranking (1224), and the per-cell merge planner.
 */

const UUID_A = "0197c400-0000-7000-8000-0000000000a1";
const UUID_B = "0197c400-0000-7000-8000-0000000000a2";
const UUID_C = "0197c400-0000-7000-8000-0000000000a3";
const UUID_D = "0197c400-0000-7000-8000-0000000000a4";
const UUID_E = "0197c400-0000-7000-8000-0000000000a5";

/* -------------------------------------------------------------------------- *
 * Wire schema
 * -------------------------------------------------------------------------- */

describe("MarkCellArgSchema (chk_mark_entries_absent on the wire)", () => {
  it("accepts marks XOR absent", () => {
    expect(
      MarkCellArgSchema.safeParse({
        entryId: UUID_A,
        studentId: UUID_B,
        obtainedMarks: 87,
        isAbsent: false,
      }).success,
    ).toBe(true);
    expect(
      MarkCellArgSchema.safeParse({
        entryId: UUID_A,
        studentId: UUID_B,
        obtainedMarks: null,
        isAbsent: true,
      }).success,
    ).toBe(true);
  });

  it("rejects absent-with-marks and present-with-null (both CHK violations)", () => {
    expect(
      MarkCellArgSchema.safeParse({
        entryId: UUID_A,
        studentId: UUID_B,
        obtainedMarks: 87,
        isAbsent: true,
      }).success,
    ).toBe(false);
    expect(
      MarkCellArgSchema.safeParse({
        entryId: UUID_A,
        studentId: UUID_B,
        obtainedMarks: null,
        isAbsent: false,
      }).success,
    ).toBe(false);
  });

  it("rejects negative and fractional marks (whole smallint, 08 §6.2)", () => {
    for (const obtainedMarks of [-1, 12.5]) {
      expect(
        MarkCellArgSchema.safeParse({
          entryId: UUID_A,
          studentId: UUID_B,
          obtainedMarks,
          isAbsent: false,
        }).success,
      ).toBe(false);
    }
  });
});

describe("EnterMarksArgsSchema", () => {
  const base = {
    testId: UUID_A,
    testSessionId: UUID_B,
    subjectId: UUID_C,
    classId: UUID_D,
    sectionId: null,
    batchId: UUID_E,
  };

  it("enforces one cell per student (the natural key) and unique entry ids", () => {
    const duplicateStudent = EnterMarksArgsSchema.safeParse({
      ...base,
      entries: [
        { entryId: UUID_A, studentId: UUID_B, obtainedMarks: 10, isAbsent: false },
        { entryId: UUID_C, studentId: UUID_B, obtainedMarks: 11, isAbsent: false },
      ],
    });
    expect(duplicateStudent.success).toBe(false);

    const duplicateEntryId = EnterMarksArgsSchema.safeParse({
      ...base,
      entries: [
        { entryId: UUID_A, studentId: UUID_B, obtainedMarks: 10, isAbsent: false },
        { entryId: UUID_A, studentId: UUID_C, obtainedMarks: 11, isAbsent: false },
      ],
    });
    expect(duplicateEntryId.success).toBe(false);
  });

  it("requires at least one cell (a save always carries dirty cells)", () => {
    expect(EnterMarksArgsSchema.safeParse({ ...base, entries: [] }).success).toBe(
      false,
    );
  });
});

/* -------------------------------------------------------------------------- *
 * Bounds + percent (HALF-UP basis points)
 * -------------------------------------------------------------------------- */

describe("validateCellBounds", () => {
  it("accepts 0..total and absent (null)", () => {
    expect(validateCellBounds(0, 100).ok).toBe(true);
    expect(validateCellBounds(100, 100).ok).toBe(true);
    expect(validateCellBounds(null, 100).ok).toBe(true);
  });
  it("rejects above total with MRK_MARKS_EXCEED_MAX", () => {
    expect(validateCellBounds(101, 100)).toMatchObject({
      ok: false,
      code: "MRK_MARKS_EXCEED_MAX",
    });
  });
});

describe("percentBp (HALF-UP, integer-only)", () => {
  it("computes exact basis points", () => {
    expect(percentBp(80, 100)).toBe(8000);
    expect(percentBp(0, 100)).toBe(0);
    expect(percentBp(100, 100)).toBe(10_000);
  });
  it("rounds HALF-UP at the .5 boundary", () => {
    // 1/3 → 3333.33… → 3333; 2/3 → 6666.66… → 6667; 1/16 → 625 exactly.
    expect(percentBp(1, 3)).toBe(3333);
    expect(percentBp(2, 3)).toBe(6667);
    // 1/8 = 12.5% = 1250bp exact; 1/1600 → 6.25bp → rounds to 6? 12.5→13:
    // 25/200 → 1250 exact; half-up case: 1/200 → 50 exact; 1/32 → 312.5 → 313.
    expect(percentBp(1, 32)).toBe(313);
  });
  it("returns null for a zero denominator and rejects non-integers", () => {
    expect(percentBp(0, 0)).toBeNull();
    expect(() => percentBp(1.5, 10)).toThrow(RangeError);
  });
});

/* -------------------------------------------------------------------------- *
 * Grade bands (seeded 7-band scheme; 8000bp edge)
 * -------------------------------------------------------------------------- */

/** The provisioning default: A+ 9000–10000 … F 0–3299 (Stage-B seed). */
const SEED_BANDS: GradeBand[] = [
  { minPercentBp: 9000, maxPercentBp: 10_000, grade: "A+" },
  { minPercentBp: 8000, maxPercentBp: 8999, grade: "A" },
  { minPercentBp: 7000, maxPercentBp: 7999, grade: "B" },
  { minPercentBp: 6000, maxPercentBp: 6999, grade: "C" },
  { minPercentBp: 5000, maxPercentBp: 5999, grade: "D" },
  { minPercentBp: 3300, maxPercentBp: 4999, grade: "E" },
  { minPercentBp: 0, maxPercentBp: 3299, grade: "F" },
];

describe("resolveGradeBand", () => {
  it("resolves the exact 8000bp boundary into 'A' (inclusive min)", () => {
    expect(resolveGradeBand(SEED_BANDS, 8000)?.grade).toBe("A");
    expect(resolveGradeBand(SEED_BANDS, 7999)?.grade).toBe("B");
    expect(resolveGradeBand(SEED_BANDS, 8999)?.grade).toBe("A");
    expect(resolveGradeBand(SEED_BANDS, 9000)?.grade).toBe("A+");
  });
  it("covers both extremes", () => {
    expect(resolveGradeBand(SEED_BANDS, 0)?.grade).toBe("F");
    expect(resolveGradeBand(SEED_BANDS, 10_000)?.grade).toBe("A+");
  });
});

describe("validateGradeBands (TST_GRADE_BANDS_INVALID rules)", () => {
  it("accepts the seeded scheme", () => {
    expect(validateGradeBands(SEED_BANDS)).toEqual([]);
  });
  it("flags gaps, overlaps and uncovered ends", () => {
    expect(
      validateGradeBands([
        { minPercentBp: 0, maxPercentBp: 4999, grade: "F" },
        { minPercentBp: 5001, maxPercentBp: 10_000, grade: "P" }, // gap at 5000
      ]),
    ).not.toEqual([]);
    expect(
      validateGradeBands([
        { minPercentBp: 0, maxPercentBp: 5000, grade: "F" },
        { minPercentBp: 5000, maxPercentBp: 10_000, grade: "P" }, // overlap
      ]),
    ).not.toEqual([]);
    expect(
      validateGradeBands([{ minPercentBp: 100, maxPercentBp: 10_000, grade: "P" }]),
    ).not.toEqual([]);
    expect(validateGradeBands([])).not.toEqual([]);
  });
});

/* -------------------------------------------------------------------------- *
 * Standard competition ranking (1224) — 08 §6.4 decision
 * -------------------------------------------------------------------------- */

describe("rankStandardCompetition", () => {
  it("implements 1224: ties share a rank, the next rank skips", () => {
    const ranks = rankStandardCompetition([
      { key: "a", scoreBp: 9500, eligible: true },
      { key: "b", scoreBp: 9130, eligible: true },
      { key: "c", scoreBp: 9130, eligible: true },
      { key: "d", scoreBp: 8000, eligible: true },
    ]);
    expect(ranks.get("a")).toBe(1);
    expect(ranks.get("b")).toBe(2);
    expect(ranks.get("c")).toBe(2);
    expect(ranks.get("d")).toBe(4); // skips 3
  });

  it("ineligible entries rank NULL (absent below all present, 08 §6.3)", () => {
    const ranks = rankStandardCompetition([
      { key: "present", scoreBp: 100, eligible: true },
      { key: "absent", scoreBp: 0, eligible: false },
    ]);
    expect(ranks.get("present")).toBe(1);
    expect(ranks.get("absent")).toBeNull();
  });

  it("all-tied cohort: everyone is 1st", () => {
    const ranks = rankStandardCompetition([
      { key: "a", scoreBp: 5000, eligible: true },
      { key: "b", scoreBp: 5000, eligible: true },
      { key: "c", scoreBp: 5000, eligible: true },
    ]);
    expect([...ranks.values()]).toEqual([1, 1, 1]);
  });
});

/* -------------------------------------------------------------------------- *
 * Elective rule
 * -------------------------------------------------------------------------- */

describe("isStudentEnrolledInSubject", () => {
  it("no choice rows = takes all subjects; choices are exhaustive", () => {
    expect(isStudentEnrolledInSubject(undefined, "s1")).toBe(true);
    expect(isStudentEnrolledInSubject(new Set(), "s1")).toBe(true);
    expect(isStudentEnrolledInSubject(new Set(["s1"]), "s1")).toBe(true);
    expect(isStudentEnrolledInSubject(new Set(["s2"]), "s1")).toBe(false);
  });
});

/* -------------------------------------------------------------------------- *
 * Per-cell merge planner (sync §6)
 * -------------------------------------------------------------------------- */

function hlcAt(physical: number, device = "AAAA"): string {
  return encodeHlc({ physical, logical: 0, deviceId: device });
}

function cell(
  studentId: string,
  obtainedMarks: number | null,
  entryId = `e-${studentId}`,
): IncomingCell {
  return {
    entryId,
    studentId,
    obtainedMarks,
    isAbsent: obtainedMarks === null,
    remarks: null,
  };
}

describe("planCellMerge / applyCellMerge", () => {
  it("unions disjoint cells and LWWs the overlap per cell", () => {
    // Device A enters S1=80, S2=absent at t=1000.
    const afterA = applyCellMerge(
      new Map<string, ExistingCellState>(),
      [cell("S1", 80), cell("S2", null)],
      hlcAt(1000, "AAAA"),
    );
    // Device B enters S2=55 (later) and S3=70 at t=2000.
    const decisions = planCellMerge(
      afterA,
      [cell("S2", 55), cell("S3", 70)],
      hlcAt(2000, "BBBB"),
    );
    expect(decisions.map((d) => d.kind)).toEqual(["update", "insert"]);

    const afterB = applyCellMerge(afterA, [cell("S2", 55), cell("S3", 70)], hlcAt(2000, "BBBB"));
    expect(afterB.get("S1")).toMatchObject({ obtainedMarks: 80 });
    expect(afterB.get("S2")).toMatchObject({ obtainedMarks: 55, isAbsent: false });
    expect(afterB.get("S3")).toMatchObject({ obtainedMarks: 70 });
    // Existing cell identity survives the correction.
    expect(afterB.get("S2")?.id).toBe("e-S2");
  });

  it("a stale write loses per cell — the save still plans, the cell drops", () => {
    const current = applyCellMerge(
      new Map(),
      [cell("S1", 90)],
      hlcAt(5000, "AAAA"),
    );
    const decisions = planCellMerge(current, [cell("S1", 10)], hlcAt(4000, "BBBB"));
    expect(decisions[0]).toMatchObject({ kind: "stale", winningHlc: hlcAt(5000, "AAAA") });
    const after = applyCellMerge(current, [cell("S1", 10)], hlcAt(4000, "BBBB"));
    expect(after.get("S1")).toMatchObject({ obtainedMarks: 90 });
  });

  it("equal HLC = replay = noop (idempotency answers replays before merge)", () => {
    const state = applyCellMerge(new Map(), [cell("S1", 42)], hlcAt(1000));
    const decisions = planCellMerge(state, [cell("S1", 42)], hlcAt(1000));
    expect(decisions[0]?.kind).toBe("noop");
  });
});
