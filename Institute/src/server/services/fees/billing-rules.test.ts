import { describe, expect, it } from "vitest";

import { asCivilDate } from "@/lib/dates";
import {
  civilDaysBetween,
  composeMonthlyInvoice,
  deriveInvoiceStatus,
  discountCoversPeriod,
  lateFeeAccrual,
  orderDiscounts,
  pickStructure,
  prorateMonthlyCharge,
  type DiscountSpec,
  type MonthlyItemSpec,
  type StructureCandidate,
} from "@/server/services/fees/billing-rules";

/**
 * Pure billing rules (08 §1.3/§1.4/§1.9): structure effective-dating
 * resolution, the BINDING discount order of operations, proration modes and
 * late-fee accrual — all without a database.
 */

const d = asCivilDate;

/* -------------------------------------------------------------------------- *
 * Structure resolution (08 §1.3 step 1)
 * -------------------------------------------------------------------------- */

describe("pickStructure — first match wins, effective at P", () => {
  const enrollment = { classId: "class-9", batchId: "batch-26" };
  const candidates: StructureCandidate[] = [
    { id: "default-old", classId: null, batchId: null, effectiveFrom: d("2025-04-01") },
    { id: "class-only", classId: "class-9", batchId: null, effectiveFrom: d("2025-04-01") },
    { id: "exact-v1", classId: "class-9", batchId: "batch-26", effectiveFrom: d("2025-04-01") },
    { id: "exact-v2", classId: "class-9", batchId: "batch-26", effectiveFrom: d("2026-06-01") },
  ];

  it("explicit student_fee_assignments pin wins outright", () => {
    expect(pickStructure(candidates, enrollment, d("2026-07-01"), "pinned")).toBe(
      "pinned",
    );
  });

  it("rung (b): (class, batch) beats (class) beats institute default", () => {
    expect(pickStructure(candidates, enrollment, d("2026-01-01"))).toBe("exact-v1");
    expect(
      pickStructure(candidates, { classId: "class-9", batchId: "other" }, d("2026-01-01")),
    ).toBe("class-only");
    expect(
      pickStructure(candidates, { classId: "class-10", batchId: "other" }, d("2026-01-01")),
    ).toBe("default-old");
  });

  it("effective dating: greatest effective_from <= P wins; future rows invisible", () => {
    expect(pickStructure(candidates, enrollment, d("2026-05-01"))).toBe("exact-v1");
    expect(pickStructure(candidates, enrollment, d("2026-06-01"))).toBe("exact-v2");
    expect(pickStructure(candidates, enrollment, d("2026-07-01"))).toBe("exact-v2");
  });

  it("a rung whose only rows are future falls through to the next rung", () => {
    const futureOnly: StructureCandidate[] = [
      { id: "exact-future", classId: "class-9", batchId: "batch-26", effectiveFrom: d("2027-01-01") },
      { id: "default", classId: null, batchId: null, effectiveFrom: d("2025-01-01") },
    ];
    expect(pickStructure(futureOnly, enrollment, d("2026-06-01"))).toBe("default");
  });

  it("no match at all -> null (nothing billed)", () => {
    expect(pickStructure([], enrollment, d("2026-06-01"))).toBeNull();
  });
});

/* -------------------------------------------------------------------------- *
 * Proration (08 §1.4)
 * -------------------------------------------------------------------------- */

describe("prorateMonthlyCharge", () => {
  const period = d("2026-06-01"); // 30-day month
  const full = 300_000n;

  it("enrollments predating the period always bill in full", () => {
    for (const mode of ["none", "half", "daily"] as const) {
      expect(prorateMonthlyCharge(full, period, d("2026-01-10"), mode)).toBe(full);
    }
  });

  it("'none' bills the whole admission month (market default)", () => {
    expect(prorateMonthlyCharge(full, period, d("2026-06-25"), "none")).toBe(full);
  });

  it("'half': after the 15th pays half, on/before the 15th pays full", () => {
    expect(prorateMonthlyCharge(full, period, d("2026-06-16"), "half")).toBe(150_000n);
    expect(prorateMonthlyCharge(full, period, d("2026-06-15"), "half")).toBe(full);
  });

  it("'daily': amount x remaining_days / days_in_month, half-up", () => {
    // Enrolled June 21 -> 10 of 30 days remain.
    expect(prorateMonthlyCharge(full, period, d("2026-06-21"), "daily")).toBe(100_000n);
    // 100 paisa over 30 days, 10 remaining -> 33.33… rounds half-up to 33.
    expect(prorateMonthlyCharge(100n, period, d("2026-06-21"), "daily")).toBe(33n);
    // Day-1 enrollment is a full month, not a proration case.
    expect(prorateMonthlyCharge(full, period, d("2026-06-01"), "daily")).toBe(full);
  });
});

/* -------------------------------------------------------------------------- *
 * Invoice composition — the binding order of operations (08 §1.3 steps 2–5)
 * -------------------------------------------------------------------------- */

const items: MonthlyItemSpec[] = [
  { structureItemId: "i-tuition", itemType: "monthly", label: "Tuition", amountPaisa: 500_000n },
  { structureItemId: "i-lib", itemType: "other", label: "Library", amountPaisa: 50_000n },
];

function percentDiscount(
  id: string,
  bp: number,
  appliesTo: DiscountSpec["appliesTo"] = null,
): DiscountSpec {
  return {
    id,
    kind: "percent",
    percentBp: bp,
    amountPaisa: null,
    appliesTo,
    reason: "scholarship",
    effectiveFrom: d("2026-01-01"),
    effectiveTo: null,
  };
}

function fixedDiscount(id: string, amount: bigint): DiscountSpec {
  return {
    id,
    kind: "fixed",
    percentBp: null,
    amountPaisa: amount,
    appliesTo: null,
    reason: "sibling",
    effectiveFrom: d("2026-01-01"),
    effectiveTo: null,
  };
}

describe("composeMonthlyInvoice", () => {
  const base = {
    period: d("2026-06-01"),
    enrolledOn: d("2026-01-05"),
    proration: "none" as const,
  };

  it("empty item set -> null (job skips the student)", () => {
    expect(composeMonthlyInvoice({ ...base, items: [], discounts: [] })).toBeNull();
  });

  it("no discounts: gross == net, one charge line per item", () => {
    const composed = composeMonthlyInvoice({ ...base, items, discounts: [] });
    expect(composed).not.toBeNull();
    expect(composed?.grossPaisa).toBe(550_000n);
    expect(composed?.netPaisa).toBe(550_000n);
    expect(composed?.charges).toHaveLength(2);
    expect(composed?.discounts).toHaveLength(0);
  });

  it("percentages compute on the STEP-2 BASE, never compounding", () => {
    const composed = composeMonthlyInvoice({
      ...base,
      items,
      discounts: [percentDiscount("d1", 1_000), percentDiscount("d2", 2_000)],
    });
    // 10% of 550,000 + 20% of 550,000 — the second is NOT 20% of the
    // post-d1 remainder (that would be 99,000).
    expect(composed?.discountPaisa).toBe(55_000n + 110_000n);
    expect(composed?.netPaisa).toBe(385_000n);
  });

  it("applies_to scopes the percentage base to matching item types", () => {
    const composed = composeMonthlyInvoice({
      ...base,
      items,
      discounts: [percentDiscount("d1", 5_000, "monthly")],
    });
    // 50% of tuition (500,000) only — the library line is untouched.
    expect(composed?.discountPaisa).toBe(250_000n);
    expect(composed?.netPaisa).toBe(300_000n);
  });

  it("fixed discounts subtract after percentages; net floors at 0", () => {
    const composed = composeMonthlyInvoice({
      ...base,
      items,
      discounts: [percentDiscount("d1", 10_000), fixedDiscount("d2", 100_000n)],
    });
    // Full waiver already consumes the whole base; the fixed line is capped
    // to the remaining 0 and dropped.
    expect(composed?.discountPaisa).toBe(550_000n);
    expect(composed?.netPaisa).toBe(0n);
    expect(composed?.discounts.map((line) => line.discountId)).toEqual(["d1"]);
  });

  it("half-up rounding at derivation (ADR-7)", () => {
    const odd: MonthlyItemSpec[] = [
      { structureItemId: "i", itemType: "monthly", label: "T", amountPaisa: 333n },
    ];
    const composed = composeMonthlyInvoice({
      ...base,
      items: odd,
      discounts: [percentDiscount("d1", 5_000)],
    });
    // 50% of 333 = 166.5 -> 167 (half-up).
    expect(composed?.discountPaisa).toBe(167n);
  });

  it("proration happens at step 2, so discounts see the prorated base", () => {
    const composed = composeMonthlyInvoice({
      items,
      discounts: [percentDiscount("d1", 2_500)],
      period: d("2026-06-01"),
      enrolledOn: d("2026-06-20"),
      proration: "half",
    });
    // Half month: 250,000 + 25,000 = 275,000 gross; 25% -> 68,750.
    expect(composed?.grossPaisa).toBe(275_000n);
    expect(composed?.discountPaisa).toBe(68_750n);
    expect(composed?.netPaisa).toBe(206_250n);
  });

  it("fold order is deterministic: percent, then fixed, then date, then id", () => {
    const ordered = orderDiscounts([
      fixedDiscount("z-fixed", 10n),
      percentDiscount("b-pct", 100),
      { ...percentDiscount("a-pct", 100), effectiveFrom: d("2026-02-01") },
    ]);
    expect(ordered.map((discount) => discount.id)).toEqual([
      "b-pct", // earliest percent
      "a-pct",
      "z-fixed",
    ]);
  });
});

describe("discountCoversPeriod", () => {
  it("covers from effective_from through effective_to inclusive", () => {
    const window = { effectiveFrom: d("2026-06-01"), effectiveTo: d("2026-08-01") };
    expect(discountCoversPeriod(window, d("2026-05-01"))).toBe(false);
    expect(discountCoversPeriod(window, d("2026-06-01"))).toBe(true);
    expect(discountCoversPeriod(window, d("2026-08-01"))).toBe(true);
    expect(discountCoversPeriod(window, d("2026-09-01"))).toBe(false);
  });

  it("open-ended discounts cover every later period", () => {
    expect(
      discountCoversPeriod(
        { effectiveFrom: d("2026-06-01"), effectiveTo: null },
        d("2030-01-01"),
      ),
    ).toBe(true);
  });
});

/* -------------------------------------------------------------------------- *
 * Late-fee accrual (08 §1.9)
 * -------------------------------------------------------------------------- */

describe("lateFeeAccrual", () => {
  const dueDate = d("2026-06-10");
  const baseInput = {
    dueDate,
    balancePaisa: 500_000n,
    alreadyAppliedPaisa: 0n,
    hasAnyApplication: false,
  };

  it("inside due date + grace -> 0", () => {
    const rule = { kind: "fixed" as const, graceDays: 3, amountPaisa: 20_000n, percentBp: null, capPaisa: null };
    expect(lateFeeAccrual({ ...baseInput, rule, today: d("2026-06-13") })).toBe(0n);
    expect(lateFeeAccrual({ ...baseInput, rule, today: d("2026-06-14") })).toBe(20_000n);
  });

  it("fixed: one line ever", () => {
    const rule = { kind: "fixed" as const, graceDays: 0, amountPaisa: 20_000n, percentBp: null, capPaisa: null };
    expect(lateFeeAccrual({ ...baseInput, rule, today: d("2026-06-20") })).toBe(20_000n);
    expect(
      lateFeeAccrual({
        ...baseInput,
        rule,
        today: d("2026-06-21"),
        alreadyAppliedPaisa: 20_000n,
        hasAnyApplication: true,
      }),
    ).toBe(0n);
  });

  it("percent: once, half-up on the CURRENT balance, cap-bounded", () => {
    const rule = { kind: "percent" as const, graceDays: 0, amountPaisa: null, percentBp: 250, capPaisa: 10_000n };
    // 2.5% of 500,000 = 12,500 -> capped at 10,000.
    expect(lateFeeAccrual({ ...baseInput, rule, today: d("2026-06-20") })).toBe(10_000n);
    expect(
      lateFeeAccrual({
        ...baseInput,
        rule,
        today: d("2026-06-21"),
        hasAnyApplication: true,
        alreadyAppliedPaisa: 10_000n,
      }),
    ).toBe(0n);
  });

  it("per_day: accrual difference catches up missed days without breaching the cap", () => {
    const rule = { kind: "per_day" as const, graceDays: 0, amountPaisa: 10_000n, percentBp: null, capPaisa: 25_000n };
    // Day 1 overdue.
    expect(lateFeeAccrual({ ...baseInput, rule, today: d("2026-06-11") })).toBe(10_000n);
    // Job skipped a day; day 3 catches up to min(3x10k, cap 25k) - 10k = 15k.
    expect(
      lateFeeAccrual({
        ...baseInput,
        rule,
        today: d("2026-06-13"),
        alreadyAppliedPaisa: 10_000n,
        hasAnyApplication: true,
      }),
    ).toBe(15_000n);
    // Cap reached: nothing further accrues.
    expect(
      lateFeeAccrual({
        ...baseInput,
        rule,
        today: d("2026-06-14"),
        alreadyAppliedPaisa: 25_000n,
        hasAnyApplication: true,
      }),
    ).toBe(0n);
  });

  it("settled invoices never accrue", () => {
    const rule = { kind: "fixed" as const, graceDays: 0, amountPaisa: 20_000n, percentBp: null, capPaisa: null };
    expect(
      lateFeeAccrual({ ...baseInput, rule, today: d("2026-06-20"), balancePaisa: 0n }),
    ).toBe(0n);
  });
});

describe("small helpers", () => {
  it("civilDaysBetween crosses month/year boundaries", () => {
    expect(civilDaysBetween(d("2026-06-10"), d("2026-06-13"))).toBe(3);
    expect(civilDaysBetween(d("2026-12-30"), d("2027-01-02"))).toBe(3);
  });

  it("deriveInvoiceStatus", () => {
    expect(deriveInvoiceStatus(100n, 0n)).toBe("issued");
    expect(deriveInvoiceStatus(100n, 40n)).toBe("partially_paid");
    expect(deriveInvoiceStatus(100n, 100n)).toBe("paid");
    expect(deriveInvoiceStatus(0n, 0n)).toBe("paid");
  });
});
