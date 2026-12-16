"use server";

import { headers } from "next/headers";
import { AuthError } from "next-auth";
import { z } from "zod";

import { roleHome, sanitizeNextPath } from "@/lib/auth-routes";
import { AppError, toEnvelope } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { fail, ok, type ActionResult } from "@/lib/result";
import { signIn, signOut, unstable_update } from "@/server/auth";
import { sanitizeIp } from "@/server/auth/credentials";
import { authTx } from "@/server/auth/db";
import {
  checkPasswordPolicy,
  hashPassword,
  isBreachedPassword,
  verifyPassword,
} from "@/server/auth/password";
import { requireSession } from "@/server/auth/session";

/**
 * Auth Server Actions (04 §1.7 — session mutations live here, not in a
 * feature module). Per ADR-9 they never throw across the wire: every outcome
 * is an ActionResult with a machine-readable envelope code.
 */

async function requestId(): Promise<string> {
  const h = await headers();
  return h.get("x-request-id") ?? newId();
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------

const signInSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(1).max(1024),
  next: z.string().optional(),
});

export type SignInInput = z.infer<typeof signInSchema>;

/**
 * Credentials sign-in. Failure copy is deliberately uniform — bad email, bad
 * password, disabled account and lockout are indistinguishable (04 §6.8).
 */
export async function signInAction(
  input: SignInInput,
): Promise<ActionResult<{ redirectTo: string }>> {
  const rid = await requestId();
  const parsed = signInSchema.safeParse(input);
  if (!parsed.success) {
    return fail(
      toEnvelope(
        new AppError(
          "AUTH_INVALID_CREDENTIALS",
          "The email or password you entered is incorrect.",
          401,
        ),
        rid,
      ),
    );
  }

  try {
    await signIn("credentials", {
      email: parsed.data.email,
      password: parsed.data.password,
      redirect: false,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return fail(
        toEnvelope(
          new AppError(
            "AUTH_INVALID_CREDENTIALS",
            "The email or password you entered is incorrect.",
            401,
            { cause: error },
          ),
          rid,
        ),
      );
    }
    throw error;
  }

  // signIn() succeeded, so the session cookie is queued on the response —
  // but the SAME-request `auth()` read cannot see it (Next 16 server
  // actions read the ORIGINAL request cookies, not pending mutations).
  // Derive the landing from the just-verified user row instead.
  const user = await authTx((tx) =>
    tx.user.findFirst({
      where: { email: parsed.data.email, deletedAt: null },
      select: { role: true, mustChangePassword: true },
    }),
  );
  if (user === null) {
    return fail(
      toEnvelope(
        new AppError(
          "AUTH_INVALID_CREDENTIALS",
          "The email or password you entered is incorrect.",
          401,
        ),
        rid,
      ),
    );
  }

  const redirectTo = user.mustChangePassword
    ? "/change-password"
    : (sanitizeNextPath(parsed.data.next) ?? roleHome(user.role));
  return ok({ redirectTo });
}

// ---------------------------------------------------------------------------
// Sign out
// ---------------------------------------------------------------------------

/** Sign out: Auth.js clears the cookie; the signOut event revokes the row. */
export async function signOutAction(): Promise<
  ActionResult<{ redirectTo: string }>
> {
  await signOut({ redirect: false });
  return ok({ redirectTo: "/login" });
}

// ---------------------------------------------------------------------------
// Change password
// ---------------------------------------------------------------------------

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().min(1).max(1024),
});

export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/**
 * Change the caller's password (04 §1.1, §1.5): verify the old password,
 * enforce the strength policy (zxcvbn ≥ 3) + HIBP fail-open check, re-hash
 * with argon2id, clear must_change_password, record `password_changed`, and
 * revoke every other session of the user (current sid survives).
 */
export async function changePasswordAction(
  input: ChangePasswordInput,
): Promise<ActionResult<{ changed: true }>> {
  const rid = await requestId();

  let session;
  try {
    session = await requireSession();
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }

  const parsed = changePasswordSchema.safeParse(input);
  if (!parsed.success) {
    return fail(toEnvelope(parsed.error, rid));
  }
  const { currentPassword, newPassword } = parsed.data;
  const { id: userId, sessionId } = session.user;

  const user = await authTx((tx) =>
    tx.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { passwordHash: true, email: true, fullName: true, instituteId: true },
    }),
  );
  if (user === null) {
    return fail(
      toEnvelope(
        new AppError("AUTH_UNAUTHENTICATED", "Your session is no longer valid.", 401),
        rid,
      ),
    );
  }

  if (!(await verifyPassword(user.passwordHash, currentPassword))) {
    return fail(
      toEnvelope(
        new AppError(
          "AUTH_INVALID_CREDENTIALS",
          "Your current password is incorrect.",
          401,
        ),
        rid,
      ),
    );
  }

  const policy = checkPasswordPolicy(newPassword, [user.email, user.fullName]);
  if (!policy.ok) {
    return fail(
      toEnvelope(
        new AppError("VAL_WEAK_PASSWORD", policy.message, 400, {
          details: { code: policy.code, score: policy.score },
        }),
        rid,
      ),
    );
  }

  // k-anonymity breach check — online-only, fail-open (04 §1.1).
  if (await isBreachedPassword(newPassword)) {
    return fail(
      toEnvelope(
        new AppError(
          "VAL_PASSWORD_BREACHED",
          "This password has appeared in a known data breach — please choose a different one.",
          400,
        ),
        rid,
      ),
    );
  }

  const newHash = await hashPassword(newPassword);
  const now = new Date();
  const h = await headers();
  const ip = sanitizeIp(h.get("x-forwarded-for"));
  const userAgent = h.get("user-agent");

  await authTx(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { passwordHash: newHash, mustChangePassword: false },
    });
    // Revoke all other sessions of this user (04 §1.5 revocation triggers).
    // TODO(stage-B integrator): also write deny:sid entries to the Redis
    // denylist once the DAL denylist pipeline lands.
    await tx.session.updateMany({
      where: { userId, id: { not: sessionId }, revokedAt: null },
      data: { revokedAt: now, revokeReason: "password_changed" },
    });
    await tx.loginHistory.create({
      data: {
        id: newId(),
        instituteId: user.instituteId,
        userId,
        identifier: user.email,
        event: "password_changed",
        sessionId,
        ip,
        userAgent,
        occurredAt: now,
      },
    });
  });

  // Re-mint the JWT claims (mustChangePassword → false) — trigger "update"
  // persists the refreshed cookie because we are inside a Server Action.
  await unstable_update({});

  return ok({ changed: true });
}
