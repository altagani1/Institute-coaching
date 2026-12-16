import type { NextAuthConfig } from "next-auth";
import type { JWT } from "next-auth/jwt";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";

import { newId } from "@/lib/ids";
import {
  verifyCredentials,
  type AuthorizedUser,
} from "@/server/auth/credentials";
import { authTx } from "@/server/auth/db";
import {
  ACCESS_TOKEN_TTL_MS,
  isAccessTierFresh,
  rotateRefreshSession,
  SESSION_ABSOLUTE_LIFETIME_MS,
} from "@/server/auth/refresh";
import { prismaRefreshStore } from "@/server/auth/refresh-store";
import { rotationAllowed } from "@/server/auth/rotation-context";

/**
 * Auth.js v5 configuration (04 §1): Credentials provider only, JWT session
 * strategy, two-tier lifetime inside the JWE — a 15-minute access tier plus
 * a rotating refresh secret bound to a server-side `sessions` row, with a
 * 30-day absolute lifetime.
 *
 * Rotation runs in the `jwt` callback but ONLY for requests flowing through
 * the real Auth.js Route Handlers (see `rotation-context.ts` for why); RSC
 * `auth()` reads with a stale access tier fall back to a read-only session
 * check, and the SessionProvider poll performs the persisted rotation.
 */

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(1).max(1024),
});

function requestMeta(request: Request | undefined): {
  ip: string | null;
  userAgent: string | null;
} {
  const headers = request?.headers;
  return {
    ip: headers?.get("x-forwarded-for") ?? null,
    userAgent: headers?.get("user-agent") ?? null,
  };
}

/** Fresh 04 §1.3 claim set minted at sign-in. */
function mintSessionToken(token: JWT, user: AuthorizedUser): JWT {
  const now = Date.now();
  return {
    ...token,
    sub: user.id,
    name: user.name,
    email: user.email,
    iid: user.instituteId,
    role: user.role,
    pv: user.permissionsVersion,
    sid: user.sessionId,
    jti: newId(),
    aud: "app",
    accessExpiresAt: now + ACCESS_TOKEN_TTL_MS,
    absoluteExpiresAt: user.absoluteExpiresAt,
    refreshSecret: user.refreshSecret,
    mustChangePassword: user.mustChangePassword,
    instituteName: user.instituteName,
  };
}

/** Re-read mutable user fields (trigger: "update", e.g. after password change). */
async function refreshUserClaims(token: JWT): Promise<JWT | null> {
  if (typeof token.sub !== "string") return null;
  const user = await authTx((tx) =>
    tx.user.findFirst({
      where: { id: token.sub, deletedAt: null },
      select: {
        fullName: true,
        email: true,
        role: true,
        status: true,
        mustChangePassword: true,
        institute: { select: { name: true } },
      },
    }),
  );
  if (user === null || user.status !== "active") return null;
  if (typeof token.act === "string") {
    // Active impersonation (ADR-2): `role`/`iid`/`instituteName` carry the
    // TARGET institute's admin view — never clobber them from the users row
    // (which would reveal the real super_admin role mid-impersonation).
    return {
      ...token,
      name: user.fullName,
      email: user.email,
      mustChangePassword: user.mustChangePassword,
    };
  }
  return {
    ...token,
    name: user.fullName,
    email: user.email,
    role: user.role,
    mustChangePassword: user.mustChangePassword,
    instituteName: user.institute?.name ?? null,
  };
}

// ---------------------------------------------------------------------------
// Impersonation (ADR-2, 04 §1.3 `act`/`impExp` claims)
// ---------------------------------------------------------------------------

/**
 * Update-channel payload from the platform impersonation Server Actions
 * (`unstable_update({ impersonation: … })`). `null` ends impersonation.
 */
const impersonationUpdateSchema = z.object({
  impersonation: z.union([
    z.object({ id: z.uuid(), instituteId: z.uuid() }),
    z.null(),
  ]),
});

/** Drop the impersonation claims and restore the super-admin platform view. */
function stripImpersonation(token: JWT): JWT {
  const { act: _act, impExp: _impExp, impId: _impId, ...rest } = token;
  return { ...rest, role: "super_admin", iid: null, instituteName: null };
}

/**
 * Apply an impersonation start/stop travelling through the session-update
 * channel. SECURITY: the payload is untrusted — any signed-in browser can
 * POST `{ data: { impersonation: … } }` to the session endpoint with its CSRF
 * token. Entering impersonation therefore requires (a) the REAL role on the
 * refreshed token to be `super_admin` and not already impersonating, and
 * (b) a LIVE `impersonation_sessions` row (created only by the audited
 * `startImpersonationAction`) owned by this user for that institute. The
 * minted claims (`instituteName`, `impExp`) come from the DB row, never from
 * the payload. Clearing (`null`) is de-escalation and always allowed.
 */
async function applyImpersonationUpdate(
  token: JWT,
  data: unknown,
): Promise<JWT> {
  const parsed = impersonationUpdateSchema.safeParse(data);
  if (!parsed.success) return token; // not an impersonation update
  const requested = parsed.data.impersonation;

  if (requested === null) {
    return typeof token.act === "string" ? stripImpersonation(token) : token;
  }

  if (token.role !== "super_admin" || typeof token.act === "string") {
    return token;
  }

  const row = await authTx((tx) =>
    tx.impersonationSession.findFirst({
      where: {
        id: requested.id,
        superAdminId: token.sub,
        instituteId: requested.instituteId,
        endedAt: null,
      },
      select: {
        expiresAt: true,
        institute: { select: { name: true } },
      },
    }),
  );
  if (row === null || row.expiresAt.getTime() <= Date.now()) return token;

  return {
    ...token,
    iid: requested.instituteId,
    role: "admin",
    instituteName: row.institute.name,
    act: token.sub,
    impId: requested.id,
    impExp: row.expiresAt.getTime(),
  };
}

export const authConfig: NextAuthConfig = {
  // Foundations tree mount (04 §1.1): /api/v1/auth/[...nextauth].
  basePath: "/api/v1/auth",
  trustHost: true,
  session: {
    strategy: "jwt",
    // Cookie/JWE lifetime = the absolute session lifetime; the 15-minute
    // access tier is governed by the accessExpiresAt claim (04 §1.2).
    maxAge: SESSION_ABSOLUTE_LIFETIME_MS / 1000,
  },
  pages: {
    signIn: "/login",
  },
  providers: [
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const parsed = credentialsSchema.safeParse(credentials);
        if (!parsed.success) return null;
        const { ip, userAgent } = requestMeta(request);
        return verifyCredentials({
          email: parsed.data.email,
          password: parsed.data.password,
          ip,
          userAgent,
        });
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, trigger, session }) {
      // Initial sign-in: authorize() just created the sessions row.
      if (user !== undefined && trigger === "signIn") {
        return mintSessionToken(token, user as AuthorizedUser);
      }

      // `useSession().update()` / `unstable_update()` — e.g. right after a
      // password change so must_change_password clears immediately, or an
      // impersonation start/stop from the platform Server Actions.
      if (trigger === "update") {
        const refreshed = await refreshUserClaims(token);
        if (refreshed === null) return null;
        return applyImpersonationUpdate(refreshed, session);
      }

      const now = new Date();

      // Expired impersonation window (04 §1.3: non-renewable, ≤ 60 min):
      // deterministically restore the super-admin view. On RSC reads the
      // stripped token cannot persist to the cookie, but it is recomputed
      // identically on every read; the next SessionProvider poll through the
      // Auth.js route handlers persists it.
      if (
        typeof token.impExp === "number" &&
        now.getTime() >= token.impExp
      ) {
        token = stripImpersonation(token);
      }

      // Hard stop at the absolute lifetime (04 §1.2).
      if (
        typeof token.absoluteExpiresAt === "number" &&
        now.getTime() >= token.absoluteExpiresAt
      ) {
        return null;
      }

      if (isAccessTierFresh(token.accessExpiresAt, now)) return token;

      if (typeof token.sid !== "string" || typeof token.refreshSecret !== "string") {
        return null;
      }

      if (!rotationAllowed()) {
        // RSC/Server-Action read with a stale tier: the rotated cookie could
        // not reach the browser from here, so do a READ-ONLY revocation and
        // lifetime check instead and leave rotation to the next request that
        // hits the Auth.js route handlers (SessionProvider polls ~4 min).
        const row = await prismaRefreshStore.find(token.sid);
        if (
          row === null ||
          row.revokedAt !== null ||
          now.getTime() >= row.absoluteExpiresAt.getTime()
        ) {
          return null;
        }
        return token;
      }

      const outcome = await rotateRefreshSession(prismaRefreshStore, {
        sessionId: token.sid,
        presentedSecret: token.refreshSecret,
        now,
        identifier: token.email ?? "",
      });

      if (outcome.status !== "rotated") {
        // Reuse detection revoked the family, or the session is dead —
        // returning null clears the session cookie (re-authentication).
        return null;
      }

      return {
        ...token,
        jti: newId(),
        accessExpiresAt: now.getTime() + ACCESS_TOKEN_TTL_MS,
        refreshSecret: outcome.secret,
      };
    },

    session({ session, token }) {
      return {
        ...session,
        accessExpiresAt: token.accessExpiresAt ?? 0,
        user: {
          ...session.user,
          id: token.sub ?? "",
          name: token.name ?? null,
          email: token.email ?? "",
          role: token.role ?? "receptionist",
          instituteId: token.iid ?? null,
          instituteName: token.instituteName ?? null,
          sessionId: token.sid ?? "",
          mustChangePassword: token.mustChangePassword ?? false,
          permissionsVersion: token.pv ?? "",
          // Impersonation attribution (ADR-2): present ⇔ `act` claim set.
          ...(typeof token.act === "string" && typeof token.impId === "string"
            ? {
                onBehalfOf: token.act,
                impersonationId: token.impId,
                impersonationExpiresAt: token.impExp,
              }
            : {}),
        },
      };
    },
  },
  events: {
    async signOut(message) {
      // JWT strategy → the message carries the token. Revoke the sessions
      // row and record the logout; never throw from an event.
      if (!("token" in message) || message.token === null) return;
      const token = message.token;
      if (typeof token.sid !== "string") return;
      const now = new Date();
      try {
        await authTx(async (tx) => {
          await tx.session.updateMany({
            where: { id: token.sid, revokedAt: null },
            data: { revokedAt: now, revokeReason: "logout" },
          });
          await tx.loginHistory.create({
            data: {
              id: newId(),
              instituteId: token.iid ?? null,
              userId: token.sub ?? null,
              identifier: token.email ?? "",
              event: "logout",
              sessionId: token.sid,
              occurredAt: now,
            },
          });
        });
      } catch (error) {
        console.error("[auth] signOut revocation failed", error);
      }
    },
  },
};
