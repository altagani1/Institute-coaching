import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";

import { AppError } from "@/lib/errors";

/**
 * PII envelope crypto (04 §6.7) — AES-256-GCM `v1.<kid>.<iv>.<tag>.<ct>`
 * envelopes plus the HMAC-SHA256 blind index used for equality lookups
 * (`students.cnic_hash`, `student_phones.phone_hash`).
 *
 * ONE implementation shared by the seed (`prisma/seed/lib.ts` re-exports
 * these) and the runtime write paths (the `students.admit` rebase handler,
 * the students master-table field configs, Server Actions), so seeded
 * ciphertexts and runtime ciphertexts are interchangeable.
 *
 * Key derivation is dev-grade on purpose (extracted verbatim from the Stage-A
 * seed): both keys derive from `PII_KEY_SECRET` (falling back to
 * `AUTH_SECRET`, then a fixed dev constant) via SHA-256 domain separation.
 * Real KMS-backed key management replaces {@link resolveKeys} without
 * touching the envelope format — the `kid` segment exists for that rotation.
 *
 * `server-only` note: deliberately NOT imported so the tsx-run seed can share
 * this module (same pattern as `write-audit.ts`). Never import from client
 * code — the keys live in server env.
 */

export const PII_ENVELOPE_VERSION = "v1";
const DEV_KEY_ID = "dev1";
const DEV_FALLBACK_SECRET = "institute-erp-dev-seed-key";

interface PiiKeys {
  encKey: Buffer;
  hmacKey: Buffer;
  keyId: string;
}

let cached: { secret: string; keys: PiiKeys } | undefined;

/** Lazy per-secret key derivation (env may load after module import). */
function resolveKeys(): PiiKeys {
  const secret =
    process.env.PII_KEY_SECRET ?? process.env.AUTH_SECRET ?? DEV_FALLBACK_SECRET;
  if (cached !== undefined && cached.secret === secret) return cached.keys;
  const keys: PiiKeys = {
    encKey: createHash("sha256").update(`${secret}:enc`).digest(),
    hmacKey: createHash("sha256").update(`${secret}:hmac`).digest(),
    keyId: DEV_KEY_ID,
  };
  cached = { secret, keys };
  return keys;
}

/** Encrypt a PII value into the `v1.<kid>.<iv>.<tag>.<ct>` envelope. */
export function encryptPii(plaintext: string): string {
  const { encKey, keyId } = resolveKeys();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PII_ENVELOPE_VERSION}.${keyId}.${iv.toString("base64url")}.${tag.toString("base64url")}.${ct.toString("base64url")}`;
}

/** Decrypt a {@link encryptPii} envelope. Throws `INT_PII_ENVELOPE` on tamper. */
export function decryptPii(envelope: string): string {
  const parts = envelope.split(".");
  const [version, keyId, ivB64, tagB64, ctB64] = parts;
  if (
    parts.length !== 5 ||
    version !== PII_ENVELOPE_VERSION ||
    keyId === undefined ||
    ivB64 === undefined ||
    tagB64 === undefined ||
    ctB64 === undefined
  ) {
    throw new AppError(
      "INT_PII_ENVELOPE",
      "Malformed PII envelope — expected 'v1.<kid>.<iv>.<tag>.<ct>'.",
      500,
    );
  }
  const keys = resolveKeys();
  if (keyId !== keys.keyId) {
    throw new AppError(
      "INT_PII_ENVELOPE",
      `Unknown PII key id '${keyId}' — key rotation requires a decryptor for it.`,
      500,
    );
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      keys.encKey,
      Buffer.from(ivB64, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ctB64, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch (cause) {
    throw new AppError(
      "INT_PII_ENVELOPE",
      "PII envelope failed authentication — wrong key or tampered data.",
      500,
      { cause },
    );
  }
}

/**
 * Deterministic blind index over a NORMALIZED value (13-digit CNIC, E.164
 * phone). Equality-only: supports duplicate detection and exact lookups
 * without decrypting.
 */
export function blindIndex(normalized: string): string {
  return createHmac("sha256", resolveKeys().hmacKey)
    .update(normalized)
    .digest("hex");
}

/** Normalize a Pakistani phone number to E.164 (`+92…`) for enc/hash. */
export function normalizePhonePk(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("92")) return `+${digits}`;
  if (digits.startsWith("0")) return `+92${digits.slice(1)}`;
  return `+92${digits}`;
}

/** Normalize a CNIC/B-Form to its 13 bare digits (dashes/spaces stripped). */
export function normalizeCnic(raw: string): string {
  return raw.replace(/\D/g, "");
}

/** Last four digits of a phone, from its E.164 form (mirrors the seed). */
export function phoneLast4(raw: string): string {
  return normalizePhonePk(raw).slice(-4);
}
