import { describe, expect, it } from "vitest";

import { newId } from "@/lib/ids";

import {
  buildCreateVoucherArgs,
  civilToPeriodKey,
  computeNetPaisa,
  CreateVoucherArgsSchema,
  formatPeriod,
  isTemplateDue,
  nextDuePeriod,
  PeriodKeySchema,
  periodStartCivil,
  voucherEntityIds,
  type VoucherFormValues,
} from "@/features/expenses/schemas";
import { asCivilDate } from "@/lib/dates";

/**
 * Expenses contract units: payslip net arithmetic (02 §4.8 CHK mirror),
 * period-key math, the recurring-template due gate (08 §2.2 generator
 * semantics), and the form → wire args builder.
 */

describe("computeNetPaisa (net = gross + allowances − deductions)", () => {
  it("computes the DB CHK identity exactly in bigint paisa", () => {
    expect(computeNetPaisa(3_000_000n, 0n, 0n)).toBe(3_000_000n);
    expect(computeNetPaisa(3_000_000n, 250_000n, 100_000n)).toBe(3_150_000n);
    expect(computeNetPaisa(3_000_000n, 0n, 3_000_000n)).toBe(0n);
  });

  it("goes negative when deductions exceed gross+allowances (caller must reject)", () => {
    expect(computeNetPaisa(100_000n, 0n, 100_001n)).toBe(-1n);
  });

  it("never loses paisa precision at large magnitudes", () => {
    const gross = 92_233_720_368_547_758n; // > 2^53 — Number would corrupt
    expect(computeNetPaisa(gross, 1n, 1n)).toBe(gross);
  });
});

describe("period keys", () => {
  it("accepts YYYY-MM and rejects malformed keys", () => {
    expect(PeriodKeySchema.safeParse("2026-07").success).toBe(true);
    expect(PeriodKeySchema.safeParse("2026-13").success).toBe(false);
    expect(PeriodKeySchema.safeParse("2026-7").success).toBe(false);
    expect(PeriodKeySchema.safeParse("2026-07-01").success).toBe(false);
  });

  it("round-trips period ↔ first-of-month civil date", () => {
    expect(periodStartCivil("2026-07")).toBe("2026-07-01");
    expect(civilToPeriodKey(asCivilDate("2026-07-26"))).toBe("2026-07");
  });

  it("formats a human label", () => {
    expect(formatPeriod("2026-07")).toBe("July 2026");
  });
});

describe("nextDuePeriod / isTemplateDue (generator gate, 02 §7.3)", () => {
  it("a never-generated template is due immediately", () => {
    expect(nextDuePeriod(null, "monthly")).toBeNull();
    expect(
      isTemplateDue(
        { lastGeneratedPeriod: null, frequency: "monthly", dayOfMonth: 1 },
        "2026-07",
        1,
      ),
    ).toBe(true);
  });

  it("steps by frequency from the watermark", () => {
    expect(nextDuePeriod("2026-07", "monthly")).toBe("2026-08");
    expect(nextDuePeriod("2026-11", "monthly")).toBe("2026-12");
    expect(nextDuePeriod("2026-12", "monthly")).toBe("2027-01");
    expect(nextDuePeriod("2026-07", "quarterly")).toBe("2026-10");
    expect(nextDuePeriod("2026-11", "quarterly")).toBe("2027-02");
    expect(nextDuePeriod("2026-07", "yearly")).toBe("2027-07");
  });

  it("is idempotent within the generated period (watermark blocks re-runs)", () => {
    const template = {
      lastGeneratedPeriod: "2026-07",
      frequency: "monthly" as const,
      dayOfMonth: 5,
    };
    expect(isTemplateDue(template, "2026-07", 28)).toBe(false); // already generated
    expect(isTemplateDue(template, "2026-08", 4)).toBe(false); // day not reached
    expect(isTemplateDue(template, "2026-08", 5)).toBe(true);
  });

  it("catches up a missed month (due-or-overdue, not exact-match)", () => {
    expect(
      isTemplateDue(
        {
          lastGeneratedPeriod: "2026-05",
          frequency: "monthly",
          dayOfMonth: 1,
        },
        "2026-07",
        1,
      ),
    ).toBe(true);
  });

  it("quarterly templates skip the in-between months", () => {
    const template = {
      lastGeneratedPeriod: "2026-07",
      frequency: "quarterly" as const,
      dayOfMonth: 1,
    };
    expect(isTemplateDue(template, "2026-08", 15)).toBe(false);
    expect(isTemplateDue(template, "2026-09", 15)).toBe(false);
    expect(isTemplateDue(template, "2026-10", 15)).toBe(true);
  });
});

describe("buildCreateVoucherArgs", () => {
  const values: VoucherFormValues = {
    categoryId: newId(),
    amountPaisa: "350000",
    expenseDate: "2026-07-26",
    method: "cash",
    methodRef: "",
    payeeName: "LESCO",
    description: "",
  };

  it("builds strict wire args, dropping empty optionals", () => {
    const voucherId = newId();
    const args = buildCreateVoucherArgs(voucherId, values, "PRV-K7QX-000001");
    expect(args).toEqual({
      voucher_id: voucherId,
      category_id: values.categoryId,
      amount_paisa: "350000",
      expense_date: "2026-07-26",
      method: "cash",
      payee_name: "LESCO",
      provisional_voucher_no: "PRV-K7QX-000001",
    });
    expect(voucherEntityIds(args)).toEqual([voucherId]);
  });

  it("rejects non-positive amounts and unknown fields", () => {
    expect(
      CreateVoucherArgsSchema.safeParse({
        voucher_id: newId(),
        category_id: newId(),
        amount_paisa: "0",
        expense_date: "2026-07-26",
        method: "cash",
      }).success,
    ).toBe(false);
    expect(
      CreateVoucherArgsSchema.safeParse({
        voucher_id: newId(),
        category_id: newId(),
        amount_paisa: "100",
        expense_date: "2026-07-26",
        method: "cash",
        extra_field: true,
      }).success,
    ).toBe(false);
  });

  it("rejects malformed provisional numbers", () => {
    expect(() =>
      buildCreateVoucherArgs(newId(), values, "VCH-000001"),
    ).toThrow();
  });
});
