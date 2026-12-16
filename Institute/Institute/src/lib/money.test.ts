import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addPaisa,
  formatPKR,
  paisaFromJSON,
  paisaToJSON,
  parsePKRInput,
  percentOf,
  subPaisa,
} from "@/lib/money";

const PG_BIGINT_MAX = 2n ** 63n - 1n;

describe("formatPKR", () => {
  it("formats with en-PK grouping and 2-digit paisa", () => {
    expect(formatPKR(1234567n)).toBe("Rs 12,345.67");
    expect(formatPKR(0n)).toBe("Rs 0.00");
    expect(formatPKR(5n)).toBe("Rs 0.05");
    expect(formatPKR(100n)).toBe("Rs 1.00");
    expect(formatPKR(123456789012n)).toBe("Rs 1,234,567,890.12");
  });

  it("formats negative amounts with a leading sign", () => {
    expect(formatPKR(-1234567n)).toBe("-Rs 12,345.67");
    expect(formatPKR(-1n)).toBe("-Rs 0.01");
  });

  it("formats compact amounts", () => {
    expect(formatPKR(123456700n, { compact: true })).toBe("Rs 1.2M");
    expect(formatPKR(1234500n, { compact: true })).toBe("Rs 12.3K");
    expect(formatPKR(-123456700n, { compact: true })).toBe("-Rs 1.2M");
  });

  it("rejects non-bigint input", () => {
    expect(() => formatPKR(123 as unknown as bigint)).toThrow(TypeError);
  });
});

describe("parsePKRInput", () => {
  it("accepts plain, grouped and decimal inputs", () => {
    expect(parsePKRInput("1234")).toBe(123400n);
    expect(parsePKRInput("1,234.56")).toBe(123456n);
    expect(parsePKRInput("1,234,567.89")).toBe(123456789n);
    expect(parsePKRInput("0.5")).toBe(50n);
    expect(parsePKRInput("0.05")).toBe(5n);
    expect(parsePKRInput("  250 ")).toBe(25000n);
    expect(parsePKRInput("Rs 1,234.56")).toBe(123456n);
    expect(parsePKRInput("PKR 100")).toBe(10000n);
  });

  it("rejects more than 2 decimal places", () => {
    expect(parsePKRInput("1.234")).toBeNull();
    expect(parsePKRInput("1,234.567")).toBeNull();
  });

  it("rejects malformed input", () => {
    expect(parsePKRInput("")).toBeNull();
    expect(parsePKRInput("abc")).toBeNull();
    expect(parsePKRInput("-100")).toBeNull();
    expect(parsePKRInput("1,23.45")).toBeNull(); // bad grouping
    expect(parsePKRInput("1234,567")).toBeNull(); // bad grouping
    expect(parsePKRInput(".5")).toBeNull();
    expect(parsePKRInput("1.")).toBeNull();
    expect(parsePKRInput("1 000")).toBeNull();
  });

  it("rejects amounts beyond BIGINT range", () => {
    expect(parsePKRInput((PG_BIGINT_MAX / 100n + 1n).toString())).toBeNull();
  });

  it("round-trips every non-negative paisa amount through formatPKR", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 999_999_999_999n }),
        (paisa) => {
          const formatted = formatPKR(paisa).replace(/^Rs /, "");
          expect(parsePKRInput(formatted)).toBe(paisa);
        },
      ),
    );
  });
});

describe("percentOf", () => {
  it("computes basis points exactly", () => {
    expect(percentOf(10_000n, 1_250)).toBe(1_250n); // 12.5% of Rs 100
    expect(percentOf(123_456n, 10_000)).toBe(123_456n); // 100%
    expect(percentOf(123_456n, 0)).toBe(0n);
  });

  it("rounds half up at the paisa boundary", () => {
    expect(percentOf(1_050n, 500)).toBe(53n); // 52.5 → 53
    expect(percentOf(1_030n, 500)).toBe(52n); // 51.5 → 52
    expect(percentOf(1_020n, 500)).toBe(51n); // 51.0 → 51
    expect(percentOf(999n, 1)).toBe(0n); // 0.0999 → 0
    expect(percentOf(50_000n, 1)).toBe(5n); // exactly 5
  });

  it("rounds half away from zero for negative amounts", () => {
    expect(percentOf(-1_050n, 500)).toBe(-53n);
    expect(percentOf(-1_020n, 500)).toBe(-51n);
  });

  it("rejects non-integer basis points and non-bigint amounts", () => {
    expect(() => percentOf(100n, 12.5)).toThrow(TypeError);
    expect(() => percentOf(100n, Number.NaN)).toThrow(TypeError);
    expect(() => percentOf(100 as unknown as bigint, 500)).toThrow(TypeError);
  });

  it("never drifts more than half a paisa from the rational value", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }),
        fc.integer({ min: 0, max: 20_000 }),
        (paisa, bp) => {
          const result = percentOf(paisa, bp);
          // |result * 10000 - paisa * bp| <= 5000 (half-up bound)
          const delta = result * 10_000n - paisa * BigInt(bp);
          const abs = delta < 0n ? -delta : delta;
          expect(abs <= 5_000n).toBe(true);
        },
      ),
    );
  });
});

describe("addPaisa / subPaisa", () => {
  it("adds and subtracts exactly", () => {
    expect(addPaisa(1n, 2n)).toBe(3n);
    expect(subPaisa(1n, 2n)).toBe(-1n);
    expect(addPaisa(-5n, 5n)).toBe(0n);
  });

  it("rejects non-bigint operands", () => {
    expect(() => addPaisa(1 as unknown as bigint, 2n)).toThrow(TypeError);
    expect(() => subPaisa(1n, "2" as unknown as bigint)).toThrow(TypeError);
  });

  it("rejects results outside BIGINT range", () => {
    expect(() => addPaisa(PG_BIGINT_MAX, 1n)).toThrow(RangeError);
    expect(() => subPaisa(-(2n ** 63n), 1n)).toThrow(RangeError);
  });
});

describe("JSON transport", () => {
  it("serializes to decimal strings", () => {
    expect(paisaToJSON(123456n)).toBe("123456");
    expect(paisaToJSON(-1n)).toBe("-1");
    expect(paisaToJSON(0n)).toBe("0");
  });

  it("parses valid strings and rejects garbage", () => {
    expect(paisaFromJSON("123456")).toBe(123456n);
    expect(paisaFromJSON("-42")).toBe(-42n);
    expect(() => paisaFromJSON("1.5")).toThrow(TypeError);
    expect(() => paisaFromJSON("")).toThrow(TypeError);
    expect(() => paisaFromJSON("12n")).toThrow(TypeError);
    expect(() => paisaFromJSON(123 as unknown as string)).toThrow(TypeError);
    expect(() => paisaFromJSON((2n ** 64n).toString())).toThrow(RangeError);
  });

  it("round-trips any storable amount", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(2n ** 63n), max: PG_BIGINT_MAX }),
        (paisa) => {
          expect(paisaFromJSON(paisaToJSON(paisa))).toBe(paisa);
        },
      ),
    );
  });
});
