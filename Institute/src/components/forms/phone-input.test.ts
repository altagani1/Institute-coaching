import { describe, expect, it } from "vitest";

import { formatPkPhone, normalizePkPhone } from "@/components/forms/phone-input";

describe("normalizePkPhone", () => {
  it("folds international prefixes to the local 0-form", () => {
    expect(normalizePkPhone("+92 300 1234567")).toBe("03001234567");
    expect(normalizePkPhone("00923001234567")).toBe("03001234567");
    expect(normalizePkPhone("923001234567")).toBe("03001234567");
  });

  it("passes local forms through, stripping separators", () => {
    expect(normalizePkPhone("0300-1234567")).toBe("03001234567");
    expect(normalizePkPhone("0300 1234567")).toBe("03001234567");
    expect(normalizePkPhone("042 3588 0007")).toBe("04235880007");
    expect(normalizePkPhone("")).toBe("");
  });

  it("does not mangle short partial input while typing", () => {
    expect(normalizePkPhone("03")).toBe("03");
    expect(normalizePkPhone("92")).toBe("92"); // could still become 0921… (Kohat)
  });
});

describe("formatPkPhone", () => {
  it("groups mobile numbers 4+7", () => {
    expect(formatPkPhone("03001234567")).toBe("0300 1234567");
  });

  it("leaves non-mobile numbers verbatim", () => {
    expect(formatPkPhone("04235880007")).toBe("04235880007");
    expect(formatPkPhone("")).toBe("");
  });

  it("round-trips through normalize", () => {
    for (const value of ["03001234567", "04235880007"]) {
      expect(normalizePkPhone(formatPkPhone(value))).toBe(value);
    }
  });
});
