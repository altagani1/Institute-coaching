import { hash, verify } from "@node-rs/argon2";
import { ZxcvbnFactory } from "@zxcvbn-ts/core";

/**
 * Password hashing & policy (04 §1.1):
 * - argon2id via @node-rs/argon2 with OWASP-2025 parameters
 *   (m=19456 KiB, t=2, p=1); encoded hash stored in users.password_hash.
 * - Parameter upgrades re-hash lazily on next successful login
 *   (`needsRehash`).
 * - Policy: minimum 10 characters, zxcvbn score ≥ 3, no composition rules
 *   (NIST 800-63B). HIBP k-anonymity check at set time, fail-open
 *   (04 §1.1) — see `isBreachedPassword`.
 */

export const ARGON2_PARAMS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;
export const MIN_ZXCVBN_SCORE = 3;

/** Hash a password with the current argon2id parameters. */
export async function hashPassword(password: string): Promise<string> {
  // @node-rs/argon2 defaults to Algorithm.Argon2id; the ambient const enum
  // cannot be imported under isolatedModules, so the default is deliberate
  // (same convention as prisma/seed/system.ts).
  return hash(password, ARGON2_PARAMS);
}

/** Constant-shape verify: returns false on any mismatch or malformed hash. */
export async function verifyPassword(
  encodedHash: string,
  password: string,
): Promise<boolean> {
  try {
    return await verify(encodedHash, password);
  } catch {
    return false;
  }
}

/**
 * A syntactically valid argon2id hash used to equalize timing when the
 * identifier does not resolve to a user (anti-enumeration, 04 T5).
 * Precomputed once per process.
 */
let dummyHashPromise: Promise<string> | undefined;
export async function verifyAgainstDummyHash(password: string): Promise<void> {
  dummyHashPromise ??= hashPassword(
    `dummy-${Math.random().toString(36).slice(2)}`,
  );
  await verifyPassword(await dummyHashPromise, password);
}

/**
 * True when the stored hash predates the current parameter set (or is not
 * argon2id at all) — caller re-hashes lazily after a successful verify.
 */
export function needsRehash(encodedHash: string): boolean {
  // Encoded form: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
  const match = /^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(
    encodedHash,
  );
  if (match === null) return true;
  const [, memoryCost, timeCost, parallelism] = match;
  return (
    Number(memoryCost) !== ARGON2_PARAMS.memoryCost ||
    Number(timeCost) !== ARGON2_PARAMS.timeCost ||
    Number(parallelism) !== ARGON2_PARAMS.parallelism
  );
}

// Core-only zxcvbn (no language dictionaries bundled server-side; pattern,
// sequence, keyboard and date matchers still apply). The client strength
// meter uses the same factory for consistent scoring.
const zxcvbn = new ZxcvbnFactory();

export type PasswordPolicyResult =
  | { ok: true; score: number }
  | { ok: false; code: "TOO_SHORT" | "TOO_LONG" | "TOO_WEAK"; score: number; message: string };

/**
 * Enforce the 04 §1.1 password policy. `userInputs` (email, name, …) are
 * penalized so "MyName2026!" style passwords do not pass.
 */
export function checkPasswordPolicy(
  password: string,
  userInputs: string[] = [],
): PasswordPolicyResult {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      code: "TOO_SHORT",
      score: 0,
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      ok: false,
      code: "TOO_LONG",
      score: 0,
      message: `Password must be at most ${MAX_PASSWORD_LENGTH} characters long.`,
    };
  }
  const result = zxcvbn.check(password, userInputs);
  if (result.score < MIN_ZXCVBN_SCORE) {
    return {
      ok: false,
      code: "TOO_WEAK",
      score: result.score,
      message:
        result.feedback.warning ||
        "Password is too easy to guess — use a longer, less predictable phrase.",
    };
  }
  return { ok: true, score: result.score };
}

/**
 * HIBP range-API k-anonymity breach check (04 §1.1). Online-only operation;
 * fails OPEN (returns false) when the API is unreachable or slow.
 */
export async function isBreachedPassword(password: string): Promise<boolean> {
  try {
    const { createHash } = await import("node:crypto");
    const sha1 = createHash("sha1").update(password).digest("hex").toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);
    const response = await fetch(
      `https://api.pwnedpasswords.com/range/${prefix}`,
      { signal: AbortSignal.timeout(2500) },
    );
    if (!response.ok) return false;
    const body = await response.text();
    return body
      .split("\n")
      .some((line) => line.trimEnd().split(":")[0] === suffix);
  } catch {
    return false;
  }
}
