import { newId } from "@/lib/ids";
import type { Role } from "@/lib/permissions";
import { authTx, type AuthTxClient } from "@/server/auth/db";
import {
  getLockoutStore,
  isLockedOut,
  registerFailure,
  registerSuccess,
} from "@/server/auth/lockout";
import {
  hashPassword,
  needsRehash,
  verifyAgainstDummyHash,
  verifyPassword,
} from "@/server/auth/password";
import { permissionsVersion } from "@/server/auth/permissions-version";
import {
  generateRefreshSecret,
  hashRefreshSecret,
  SESSION_ABSOLUTE_LIFETIME_MS,
} from "@/server/auth/refresh";

/**
 * Credentials verification service (04 §1.1): verify + lockout + login
 * history capture in one place. The Auth.js Credentials provider's
 * `authorize()` delegates here.
 *
 * Failure behavior is deliberately uniform: bad identifier, bad password,
 * disabled user, suspended institute and active lockout all return `null`
 * (surfaced to the client as AUTH_INVALID_CREDENTIALS) so nothing acts as an
 * account-existence or lockout oracle (04 §6.8). Every attempt lands in
 * `login_history` — `user_id` NULL for unknown identifiers so
 * credential-stuffing patterns stay visible (04 §1.7).
 */

export interface AuthorizedUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  instituteId: string | null;
  instituteName: string | null;
  mustChangePassword: boolean;
  /** Freshly created `sessions.id` (uuidv7). */
  sessionId: string;
  /** Raw refresh secret for the JWE — its hash is what the row stores. */
  refreshSecret: string;
  /** Epoch ms — login + 30 days (04 §1.2). */
  absoluteExpiresAt: number;
  /** Permissions-catalog hash (04 §1.3 `pv`). */
  permissionsVersion: string;
}

export interface CredentialsInput {
  email: string;
  password: string;
  ip?: string | null;
  userAgent?: string | null;
}

type LoginEventName =
  | "login_success"
  | "login_failed"
  | "lockout";

async function recordLoginEvent(
  tx: AuthTxClient,
  entry: {
    event: LoginEventName;
    identifier: string;
    userId?: string | null;
    instituteId?: string | null;
    sessionId?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    occurredAt: Date;
  },
): Promise<void> {
  await tx.loginHistory.create({
    data: {
      id: newId(),
      instituteId: entry.instituteId ?? null,
      userId: entry.userId ?? null,
      identifier: entry.identifier,
      event: entry.event,
      sessionId: entry.sessionId ?? null,
      ip: entry.ip ?? null,
      userAgent: entry.userAgent ?? null,
      occurredAt: entry.occurredAt,
    },
  });
}

/** Best-effort inet sanitization — Postgres rejects malformed inet values. */
export function sanitizeIp(value: string | null | undefined): string | null {
  if (!value) return null;
  const candidate = value.split(",")[0]!.trim();
  const ipv4 = /^(\d{1,3}\.){3}\d{1,3}$/;
  const ipv6 = /^[0-9a-fA-F:.]+$/;
  if (ipv4.test(candidate)) return candidate;
  if (candidate.includes(":") && ipv6.test(candidate)) return candidate;
  return null;
}

/**
 * Verify a credentials pair. Returns the session envelope on success, `null`
 * on ANY failure (uniform response, see module docs).
 */
export async function verifyCredentials(
  input: CredentialsInput,
): Promise<AuthorizedUser | null> {
  const identifier = input.email.trim().toLowerCase();
  const ip = sanitizeIp(input.ip);
  const userAgent = input.userAgent ?? null;
  const now = new Date();
  const lockouts = getLockoutStore();
  const subject = { identifier, ip };

  if (await isLockedOut(lockouts, subject, now)) {
    // Indistinguishable from a bad password; still leaves a forensic row.
    await authTx((tx) =>
      recordLoginEvent(tx, {
        event: "login_failed",
        identifier,
        ip,
        userAgent,
        occurredAt: now,
      }),
    );
    return null;
  }

  const user = await authTx((tx) =>
    tx.user.findFirst({
      where: { email: identifier, deletedAt: null },
      select: {
        id: true,
        instituteId: true,
        role: true,
        email: true,
        passwordHash: true,
        mustChangePassword: true,
        fullName: true,
        status: true,
        institute: { select: { name: true, status: true, deletedAt: true } },
      },
    }),
  );

  if (user === null) {
    // Timing-equalized: burn one argon2 verify against a dummy hash.
    await verifyAgainstDummyHash(input.password);
    const outcome = await registerFailure(lockouts, subject, now);
    await authTx(async (tx) => {
      await recordLoginEvent(tx, {
        event: "login_failed",
        identifier,
        ip,
        userAgent,
        occurredAt: now,
      });
      if (outcome.lockoutTriggered) {
        await recordLoginEvent(tx, {
          event: "lockout",
          identifier,
          ip,
          userAgent,
          occurredAt: now,
        });
      }
    });
    return null;
  }

  const passwordOk = await verifyPassword(user.passwordHash, input.password);
  if (!passwordOk) {
    const outcome = await registerFailure(lockouts, subject, now);
    await authTx(async (tx) => {
      await recordLoginEvent(tx, {
        event: "login_failed",
        identifier,
        userId: user.id,
        instituteId: user.instituteId,
        ip,
        userAgent,
        occurredAt: now,
      });
      if (outcome.lockoutTriggered) {
        await recordLoginEvent(tx, {
          event: "lockout",
          identifier,
          userId: user.id,
          instituteId: user.instituteId,
          ip,
          userAgent,
          occurredAt: now,
        });
      }
    });
    return null;
  }

  // Correct password, but the account or its institute is unusable — no
  // counter increment (a legitimate owner must not lock themselves out),
  // but the attempt is recorded.
  const instituteInactive =
    user.instituteId !== null &&
    (user.institute === null ||
      user.institute.status !== "active" ||
      user.institute.deletedAt !== null);
  if (user.status !== "active" || instituteInactive) {
    await authTx((tx) =>
      recordLoginEvent(tx, {
        event: "login_failed",
        identifier,
        userId: user.id,
        instituteId: user.instituteId,
        ip,
        userAgent,
        occurredAt: now,
      }),
    );
    return null;
  }

  await registerSuccess(lockouts, subject);

  const sessionId = newId();
  const refreshSecret = generateRefreshSecret();
  const absoluteExpiresAt = new Date(
    now.getTime() + SESSION_ABSOLUTE_LIFETIME_MS,
  );

  await authTx(async (tx) => {
    await tx.session.create({
      data: {
        id: sessionId,
        instituteId: user.instituteId,
        userId: user.id,
        refreshTokenHash: hashRefreshSecret(refreshSecret),
        rotationCount: 0,
        ip,
        userAgent,
        createdAt: now,
        lastUsedAt: now,
        absoluteExpiresAt,
      },
    });
    await recordLoginEvent(tx, {
      event: "login_success",
      identifier,
      userId: user.id,
      instituteId: user.instituteId,
      sessionId,
      ip,
      userAgent,
      occurredAt: now,
    });
    await tx.user.update({
      where: { id: user.id },
      data: { lastLoginAt: now },
    });
    // Lazy parameter-upgrade re-hash (04 §1.1).
    if (needsRehash(user.passwordHash)) {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(input.password) },
      });
    }
  });

  return {
    id: user.id,
    name: user.fullName,
    email: user.email,
    role: user.role,
    instituteId: user.instituteId,
    instituteName: user.institute?.name ?? null,
    mustChangePassword: user.mustChangePassword,
    sessionId,
    refreshSecret,
    absoluteExpiresAt: absoluteExpiresAt.getTime(),
    permissionsVersion: permissionsVersion(),
  };
}
