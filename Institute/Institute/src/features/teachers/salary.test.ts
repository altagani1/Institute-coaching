import { describe, expect, it } from "vitest";

import {
  activeRevision,
  effectiveSalaryPaisa,
  nextScheduledRevision,
} from "@/features/teachers/schemas";

/**
 * Effective-date semantics for salary terms (07 §4.1): the current salary is
 * the latest revision whose `effective_from` is not in the future; earlier
 * history and scheduled raises never leak into "current".
 */

const TODAY = "2026-07-26";

const HISTORY = [
  { effective_from: "2026-09-01", monthly_salary_paisa: "6000000" }, // scheduled
  { effective_from: "2024-04-01", monthly_salary_paisa: "4800000" }, // original
  { effective_from: "2025-04-01", monthly_salary_paisa: "5200000" }, // active
];

describe("effectiveSalaryPaisa", () => {
  it("falls back to the teacher row's salary when there is no history", () => {
    expect(effectiveSalaryPaisa([], 5200000n, TODAY)).toBe(5200000n);
  });

  it("falls back when every revision is future-dated (scheduled raise)", () => {
    const revisions = [
      { effective_from: "2026-08-01", monthly_salary_paisa: "9900000" },
    ];
    expect(effectiveSalaryPaisa(revisions, 5200000n, TODAY)).toBe(5200000n);
  });

  it("picks the LATEST revision effective on or before today, regardless of input order", () => {
    expect(effectiveSalaryPaisa(HISTORY, 1n, TODAY)).toBe(5200000n);
  });

  it("a revision effective exactly today is active (inclusive boundary)", () => {
    const revisions = [
      { effective_from: TODAY, monthly_salary_paisa: "7000000" },
      { effective_from: "2024-01-01", monthly_salary_paisa: "1000000" },
    ];
    expect(effectiveSalaryPaisa(revisions, 1n, TODAY)).toBe(7000000n);
  });

  it("accepts bigint and number amounts (Prisma rows vs mirror rows)", () => {
    expect(
      effectiveSalaryPaisa(
        [{ effective_from: "2024-01-01", monthly_salary_paisa: 4800000n }],
        1n,
        TODAY,
      ),
    ).toBe(4800000n);
    expect(
      effectiveSalaryPaisa(
        [{ effective_from: "2024-01-01", monthly_salary_paisa: 4800000 }],
        1n,
        TODAY,
      ),
    ).toBe(4800000n);
  });
});

describe("activeRevision / nextScheduledRevision", () => {
  it("splits history into the governing row and the earliest scheduled raise", () => {
    expect(activeRevision(HISTORY, TODAY)?.effective_from).toBe("2025-04-01");
    expect(nextScheduledRevision(HISTORY, TODAY)?.effective_from).toBe(
      "2026-09-01",
    );
  });

  it("returns undefined on both ends when history is empty", () => {
    expect(activeRevision([], TODAY)).toBeUndefined();
    expect(nextScheduledRevision([], TODAY)).toBeUndefined();
  });
});
