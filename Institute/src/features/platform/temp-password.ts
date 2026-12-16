/**
 * One-time temporary passwords for provisioned institute admins (02 §17.2
 * "invited state"): shown ONCE to the super admin, stored only as an argon2id
 * hash, and forced through `must_change_password` on first login.
 *
 * Alphabet excludes look-alikes (0/O, 1/l/I) so the password survives being
 * read over the phone; length 14 across four classes clears the 04 §1.1
 * policy (zxcvbn ≥ 3) with a comfortable margin. Uses Web Crypto
 * (`globalThis.crypto`) — available in Node 20+ and browsers alike, and
 * rejection sampling keeps the draw unbiased.
 */

const LOWER = "abcdefghijkmnpqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%&*+-?";
const ALL = LOWER + UPPER + DIGITS + SYMBOLS;

export const TEMP_PASSWORD_LENGTH = 14;

function randomInt(maxExclusive: number): number {
  // Rejection sampling over a byte — unbiased for maxExclusive ≤ 256.
  const limit = 256 - (256 % maxExclusive);
  const byte = new Uint8Array(1);
  for (;;) {
    crypto.getRandomValues(byte);
    const value = byte[0] ?? 0;
    if (value < limit) return value % maxExclusive;
  }
}

function pick(alphabet: string): string {
  return alphabet.charAt(randomInt(alphabet.length));
}

export function generateTempPassword(): string {
  // One character from each class, remainder from the full alphabet…
  const chars = [
    pick(LOWER),
    pick(UPPER),
    pick(DIGITS),
    pick(SYMBOLS),
    ...Array.from({ length: TEMP_PASSWORD_LENGTH - 4 }, () => pick(ALL)),
  ];
  // …then an unbiased Fisher–Yates shuffle so class positions aren't fixed.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const swap = chars[i] ?? "";
    chars[i] = chars[j] ?? "";
    chars[j] = swap;
  }
  return chars.join("");
}
