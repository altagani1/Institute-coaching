import { describe, expect, it } from "vitest";

import { AppError } from "@/lib/errors";
import {
  blindIndex,
  decryptPii,
  encryptPii,
  normalizeCnic,
  normalizePhonePk,
  phoneLast4,
} from "@/server/crypto/pii";

describe("pii envelope", () => {
  it("round-trips through the v1 envelope", () => {
    const envelope = encryptPii("3520212345671");
    expect(envelope).toMatch(
      /^v1\.dev1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
    );
    expect(decryptPii(envelope)).toBe("3520212345671");
  });

  it("produces a fresh IV per call (no deterministic ciphertext)", () => {
    expect(encryptPii("same")).not.toBe(encryptPii("same"));
  });

  it("rejects malformed and tampered envelopes with INT_PII_ENVELOPE", () => {
    for (const bad of ["", "v1.dev1.onlythree", "v2.dev1.a.b.c"]) {
      try {
        decryptPii(bad);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect((error as AppError).code).toBe("INT_PII_ENVELOPE");
      }
    }
    const parts = encryptPii("secret").split(".");
    parts[4] = parts[4] === "AAAA" ? "BBBB" : "AAAA"; // corrupt the ciphertext
    expect(() => decryptPii(parts.join("."))).toThrowError(AppError);
  });
});

describe("blind index", () => {
  it("is deterministic over normalized input", () => {
    expect(blindIndex("3520212345671")).toBe(blindIndex("3520212345671"));
    expect(blindIndex("3520212345671")).not.toBe(blindIndex("3520212345672"));
    expect(blindIndex("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("normalization", () => {
  it("normalizes Pakistani phones to E.164", () => {
    expect(normalizePhonePk("03001234567")).toBe("+923001234567");
    expect(normalizePhonePk("+92 300 1234567")).toBe("+923001234567");
    expect(normalizePhonePk("92 300 1234567")).toBe("+923001234567");
    expect(normalizePhonePk("3001234567")).toBe("+923001234567");
  });

  it("normalizes CNICs to bare digits", () => {
    expect(normalizeCnic("35202-1234567-1")).toBe("3520212345671");
    expect(normalizeCnic("35202 1234567 1")).toBe("3520212345671");
  });

  it("derives phone_last4 from the E.164 form (seed parity)", () => {
    expect(phoneLast4("0300 1234567")).toBe("4567");
  });
});
