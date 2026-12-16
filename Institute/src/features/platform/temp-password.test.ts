import { describe, expect, it } from "vitest";

import {
  generateTempPassword,
  TEMP_PASSWORD_LENGTH,
} from "./temp-password";

describe("generateTempPassword", () => {
  it("is 14 chars with all four classes, from the unambiguous alphabet", () => {
    for (let i = 0; i < 200; i++) {
      const password = generateTempPassword();
      expect(password).toHaveLength(TEMP_PASSWORD_LENGTH);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[2-9]/);
      expect(password).toMatch(/[!@#$%&*+?-]/);
      // Look-alikes excluded: 0/O, 1/l/I.
      expect(password).not.toMatch(/[01OlI]/);
    }
  });

  it("never repeats (crypto-random, 200 draws)", () => {
    const seen = new Set(
      Array.from({ length: 200 }, () => generateTempPassword()),
    );
    expect(seen.size).toBe(200);
  });
});
