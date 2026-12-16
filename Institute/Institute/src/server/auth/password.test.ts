import { describe, expect, it } from "vitest";

import {
  ARGON2_PARAMS,
  checkPasswordPolicy,
  hashPassword,
  needsRehash,
  verifyPassword,
} from "@/server/auth/password";

describe("argon2id hashing (04 §1.1 parameters)", () => {
  it("hashes with m=19456,t=2,p=1 and round-trips verification", async () => {
    const hash = await hashPassword("correct horse battery staple 7");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hash, "correct horse battery staple 7")).toBe(
      true,
    );
    expect(await verifyPassword(hash, "wrong password entirely")).toBe(false);
  });

  it("verifyPassword returns false (never throws) on malformed hashes", async () => {
    expect(await verifyPassword("not-a-hash", "whatever")).toBe(false);
    expect(await verifyPassword("", "whatever")).toBe(false);
  });
});

describe("needsRehash — lazy parameter upgrades", () => {
  it("current parameters do not need a re-hash", async () => {
    const hash = await hashPassword("some long enough password!");
    expect(needsRehash(hash)).toBe(false);
  });

  it("older/weaker parameter sets are flagged", () => {
    expect(
      needsRehash("$argon2id$v=19$m=4096,t=3,p=1$c2FsdHNhbHQ$AAAAAAAAAAA"),
    ).toBe(true);
    expect(
      needsRehash(
        `$argon2id$v=19$m=${ARGON2_PARAMS.memoryCost},t=1,p=1$c2FsdHNhbHQ$AAAAAAAAAAA`,
      ),
    ).toBe(true);
  });

  it("non-argon2id hashes (bcrypt, argon2i, garbage) are flagged", () => {
    expect(needsRehash("$2b$10$abcdefghijklmnopqrstuv")).toBe(true);
    expect(
      needsRehash("$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$AAAAAAAAAAA"),
    ).toBe(true);
    expect(needsRehash("plaintext-oops")).toBe(true);
  });
});

describe("password policy (04 §1.1: ≥10 chars, zxcvbn score ≥ 3)", () => {
  it("rejects short passwords regardless of complexity", () => {
    const result = checkPasswordPolicy("aB3$xY9!q");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.code).toBe("TOO_SHORT");
  });

  it("rejects long-but-predictable passwords (sequences/repeats)", () => {
    const result = checkPasswordPolicy("aaaaaaaaaaaaaaa");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.code).toBe("TOO_WEAK");
    expect(result.message.length).toBeGreaterThan(0);
  });

  it("rejects passwords over 128 chars", () => {
    const result = checkPasswordPolicy("x".repeat(129));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.code).toBe("TOO_LONG");
  });

  it("accepts a strong passphrase (score ≥ 3), no composition rules required", () => {
    const result = checkPasswordPolicy("mango orchard winter cricket 42");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.score).toBeGreaterThanOrEqual(3);
  });

  it("penalizes the user's own email/name as password material", () => {
    const email = "shahid.afridi@alfalah.edu.pk";
    const result = checkPasswordPolicy("shahid.afridi@alfalah.edu.pk", [
      email,
      "Shahid Afridi",
    ]);
    expect(result.ok).toBe(false);
  });
});
