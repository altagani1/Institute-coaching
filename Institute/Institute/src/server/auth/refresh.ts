import { createHash, randomBytes } from "node:crypto";

/**
 * Rotating-refresh-token state machine (04 §1.2, §1.5, §1.7).
 *
 * Pure by design: all persistence goes through the injected
 * {@link RefreshTokenStore}, so the rotate / grace-reuse / reuse-detection
 * transitions are unit-testable without a database. The Prisma-backed store
 * lives in `refresh-store.ts`; the Auth.js `jwt` callback in `config.ts` is
 * the only production caller.
 *
 * Invariants (04 §1.7):
 * - The raw refresh secret is never stored — only its SHA-256 hex hash.
 * - Rotation is in-place on the `sessions` row: the outgoing hash moves to
 *   `previous_token_hash` with a 60-second grace window for network races;
 *   `rotation_count` increments on every accepted rotation.
 * - A presented secret matching neither the current nor the in-grace
 *   previous hash is treated as token theft: the session is revoked
 *   (`revoke_reason = 'refresh_reuse'`) and a `refresh_reused` row lands in
 *   `login_history`.
 */

/** Access-token tier validity (04 §1.2 — binding 15 minutes). */
export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Grace window during which the previous refresh hash is still accepted. */
export const REFRESH_GRACE_MS = 60 * 1000;

/** Absolute session lifetime from login (04 §1.2 — binding 30 days). */
export const SESSION_ABSOLUTE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** The `sessions` columns the state machine reads. */
export interface RefreshSessionRow {
  id: string;
  userId: string;
  instituteId: string | null;
  refreshTokenHash: string;
  previousTokenHash: string | null;
  previousValidUntil: Date | null;
  rotationCount: number;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
}

export interface RotateUpdate {
  refreshTokenHash: string;
  previousTokenHash: string | null;
  previousValidUntil: Date | null;
  lastUsedAt: Date;
  ip?: string | null;
  userAgent?: string | null;
}

/** Persistence port. Implementations must make `rotate` increment `rotation_count`. */
export interface RefreshTokenStore {
  find(sessionId: string): Promise<RefreshSessionRow | null>;
  rotate(sessionId: string, update: RotateUpdate): Promise<void>;
  revoke(sessionId: string, reason: string, at: Date): Promise<void>;
  /** Synchronous-with-the-decision `login_history` write (04 §1.7). */
  recordEvent(entry: {
    event: "refresh_reused";
    userId: string;
    instituteId: string | null;
    sessionId: string;
    identifier: string;
    ip?: string | null;
    userAgent?: string | null;
    occurredAt: Date;
  }): Promise<void>;
}

export type RotationOutcome =
  /** Rotation accepted — embed `secret` in the fresh JWE. */
  | { status: "rotated"; secret: string; session: RefreshSessionRow }
  /** Token theft detected — session revoked, history recorded. Kill the cookie. */
  | { status: "reused" }
  /** Session unusable (unknown / revoked / past absolute lifetime). Re-auth. */
  | { status: "invalid"; reason: "not_found" | "revoked" | "expired" };

export interface RotateInput {
  sessionId: string;
  /** The raw refresh secret presented inside the decrypted JWE. */
  presentedSecret: string;
  now?: Date;
  ip?: string | null;
  userAgent?: string | null;
  /** For the `refresh_reused` login_history row (normalized email). */
  identifier?: string;
}

/** Mint a new 256-bit refresh secret (base64url, 43 chars). */
export function generateRefreshSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 hex of a refresh secret — the only form ever persisted. */
export function hashRefreshSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

interface GraceCacheEntry {
  presentedHash: string;
  secret: string;
  expiresAt: number;
}

/**
 * In-process dedupe of racing rotations: when two concurrent requests present
 * the same (now previous) secret inside the grace window, both receive the
 * SAME replacement secret instead of forking the token family. Best-effort —
 * a cross-instance race falls back to a second in-place rotation, which is
 * still safe (the old hash stays in `previous_token_hash` for its grace).
 */
const defaultGraceCache = new Map<string, GraceCacheEntry>();

function pruneGraceCache(cache: Map<string, GraceCacheEntry>, nowMs: number) {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= nowMs) cache.delete(key);
  }
}

/**
 * Execute one refresh-rotation transition against the sessions row.
 * See module docs for the full state table.
 */
export async function rotateRefreshSession(
  store: RefreshTokenStore,
  input: RotateInput,
  graceCache: Map<string, GraceCacheEntry> = defaultGraceCache,
): Promise<RotationOutcome> {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  pruneGraceCache(graceCache, nowMs);

  const session = await store.find(input.sessionId);
  if (session === null) return { status: "invalid", reason: "not_found" };
  if (session.revokedAt !== null) return { status: "invalid", reason: "revoked" };
  if (nowMs >= session.absoluteExpiresAt.getTime()) {
    // 04 §1.2: at absolute_expires_at rotation refuses; re-authentication only.
    return { status: "invalid", reason: "expired" };
  }

  const presentedHash = hashRefreshSecret(input.presentedSecret);

  if (presentedHash === session.refreshTokenHash) {
    // Happy path: rotate in place, keep the outgoing hash for one grace window.
    const secret = generateRefreshSecret();
    await store.rotate(session.id, {
      refreshTokenHash: hashRefreshSecret(secret),
      previousTokenHash: session.refreshTokenHash,
      previousValidUntil: new Date(nowMs + REFRESH_GRACE_MS),
      lastUsedAt: now,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    });
    graceCache.set(session.id, {
      presentedHash,
      secret,
      expiresAt: nowMs + REFRESH_GRACE_MS,
    });
    return {
      status: "rotated",
      secret,
      session: { ...session, rotationCount: session.rotationCount + 1 },
    };
  }

  const inGrace =
    session.previousTokenHash !== null &&
    presentedHash === session.previousTokenHash &&
    session.previousValidUntil !== null &&
    nowMs <= session.previousValidUntil.getTime();

  if (inGrace) {
    // Network race: the client re-presented the just-retired secret. If this
    // process performed the original rotation, hand back the same replacement
    // (idempotent). Otherwise rotate in place again WITHOUT extending grace —
    // the previous hash still dies at its original deadline.
    const cached = graceCache.get(session.id);
    if (
      cached !== undefined &&
      cached.presentedHash === presentedHash &&
      cached.expiresAt > nowMs
    ) {
      return { status: "rotated", secret: cached.secret, session };
    }
    const secret = generateRefreshSecret();
    await store.rotate(session.id, {
      refreshTokenHash: hashRefreshSecret(secret),
      previousTokenHash: session.previousTokenHash,
      previousValidUntil: session.previousValidUntil,
      lastUsedAt: now,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    });
    graceCache.set(session.id, {
      presentedHash,
      secret,
      expiresAt: session.previousValidUntil!.getTime(),
    });
    return {
      status: "rotated",
      secret,
      session: { ...session, rotationCount: session.rotationCount + 1 },
    };
  }

  // Neither current nor in-grace previous → token theft (04 §1.5): revoke the
  // whole session family and record the forensic trail.
  await store.revoke(session.id, "refresh_reuse", now);
  await store.recordEvent({
    event: "refresh_reused",
    userId: session.userId,
    instituteId: session.instituteId,
    sessionId: session.id,
    identifier: input.identifier ?? "",
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
    occurredAt: now,
  });
  graceCache.delete(session.id);
  return { status: "reused" };
}

/** True while the 15-minute access tier of a session JWT is still fresh. */
export function isAccessTierFresh(
  accessExpiresAt: number | undefined,
  now: Date = new Date(),
): boolean {
  return typeof accessExpiresAt === "number" && now.getTime() < accessExpiresAt;
}
