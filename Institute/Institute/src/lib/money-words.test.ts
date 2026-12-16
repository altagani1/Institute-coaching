import { describe, expect, it } from "vitest";

import { amountInWordsPKR, integerToWordsEn } from "@/lib/money-words";

describe("integerToWordsEn (Pakistani numbering)", () => {
  it.each<[bigint, string]>([
    [0n, "Zero"],
    [1n, "One"],
    [13n, "Thirteen"],
    [20n, "Twenty"],
    [42n, "Forty-Two"],
    [100n, "One Hundred"],
    [305n, "Three Hundred Five"],
    [999n, "Nine Hundred Ninety-Nine"],
    [1_000n, "One Thousand"],
    [3_500n, "Three Thousand Five Hundred"],
    [12_000n, "Twelve Thousand"],
    [99_999n, "Ninety-Nine Thousand Nine Hundred Ninety-Nine"],
    [1_00_000n, "One Lakh"],
    [2_50_000n, "Two Lakh Fifty Thousand"],
    [12_34_567n, "Twelve Lakh Thirty-Four Thousand Five Hundred Sixty-Seven"],
    [1_00_00_000n, "One Crore"],
    [
      98_76_54_321n,
      "Ninety-Eight Crore Seventy-Six Lakh Fifty-Four Thousand Three Hundred Twenty-One",
    ],
    // Beyond crore recurses on the crore group (10^12 = one lakh crore).
    [1_000_000_000_000n, "One Lakh Crore"],
  ])("%s → %s", (value, words) => {
    expect(integerToWordsEn(value)).toBe(words);
  });

  it("rejects negatives and non-bigints", () => {
    expect(() => integerToWordsEn(-1n)).toThrow(RangeError);
    expect(() => integerToWordsEn(5 as unknown as bigint)).toThrow(RangeError);
  });
});

describe("amountInWordsPKR", () => {
  it("words whole-rupee amounts with the Only suffix", () => {
    expect(amountInWordsPKR(350_000n)).toBe(
      "Three Thousand Five Hundred Rupees Only",
    );
    expect(amountInWordsPKR(0n)).toBe("Zero Rupees Only");
  });

  it("words paisa fractions", () => {
    expect(amountInWordsPKR(1_250n)).toBe(
      "Twelve Rupees and Fifty Paisa Only",
    );
    expect(amountInWordsPKR(1n)).toBe("Zero Rupees and One Paisa Only");
  });

  it("handles lakh/crore receipt amounts", () => {
    expect(amountInWordsPKR(1_50_00_000n)).toBe(
      "One Lakh Fifty Thousand Rupees Only",
    );
  });

  it("rejects negative paisa (receipts never word negatives)", () => {
    expect(() => amountInWordsPKR(-100n)).toThrow(RangeError);
  });
});
