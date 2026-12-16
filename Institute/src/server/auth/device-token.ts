import { errors as joseErrors, jwtVerify, SignJWT } from "jose";
import { z } from "zod";

import { env } from "@/lib/env";
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import type { Role } from "@/lib/permissions";

/**
 * Device bearer token (04 §1.6): a short-lived HS256 JWT minted by
 * `POST /api/v1/auth/token` in exchange for a valid session cookie, carried
 * by the sync client in the `Authorization` header (the service worker has
 * no cookies). Mint and verify live together so the claim set cannot drift;
 * `createRoute({ auth: 'device-jwt' })` is the only verifier.
 *
 * No `server-only` import (unit-tested like the other pure auth modules);
 * `env.AUTH_SECRET` never leaves the server because ADR-1 boundaries keep
 * `src/server` out of client bundles.
 */

export const DEVICE_TOKEN_TTL_SECONDS = 15 * 60;

/** 04 §1.6: `aud: 'sync'` — the cookie JWE uses `aud: 'app'`. */
export const DEVICE_TOKEN_AUDIENCE = "sync";

const ROLES = ["super_admin", "admin", "teacher", "receptionist"] as const;

/** Payload claims (04 §1.6). `did` is the spec name; `deviceId` the long form. */
const claimsSchema = z.object({
  userId: z.string().min(1),
  instituteId: z.string().nullable(),
  role: z.enum(ROLES),
  deviceId: z.string().optional(),
  did: z.string().optional(),
  scopeVersion: z.number().int().min(1),
  pv: z.string(),
  sid: z.string().min(1),
  jti: z.string().min(1),
});

/** Verified identity a device-JWT request runs as. */
export interface DeviceTokenContext {
  userId: string;
  /** `null` only for super_admin tokens. */
  instituteId: string | null;
  role: Role;
  /** Absent when the session has not registered a sync device yet. */
  deviceId?: string;
  /** Offline pull-bucket scope version (sync-decision §5). */
  scopeVersion: number;
  permissionsVersion: string;
  sessionId: string;
  jti: string;
}

export interface MintDeviceTokenInput {
  userId: string;
  instituteId: string | null;
  role: Role;
  sessionId: string;
  permissionsVersion: string;
  scopeVersion: number;
  deviceId?: string;
}

function signingSecret(): Uint8Array {
  return new TextEncoder().encode(env.AUTH_SECRET);
}

/** Mint a device JWT (15-minute TTL, HS256 over AUTH_SECRET, aud `sync`). */
export async function mintDeviceToken(
  input: MintDeviceTokenInput,
): Promise<{ token: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + DEVICE_TOKEN_TTL_SECONDS * 1000);
  const token = await new SignJWT({
    userId: input.userId,
    instituteId: input.instituteId,
    role: input.role,
    ...(input.deviceId !== undefined
      ? { deviceId: input.deviceId, did: input.deviceId }
      : {}),
    scopeVersion: input.scopeVersion,
    pv: input.permissionsVersion,
    sid: input.sessionId,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(input.userId)
    .setAudience(DEVICE_TOKEN_AUDIENCE)
    .setJti(newId())
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(signingSecret());
  return { token, expiresAt };
}

/**
 * Verify a device JWT and return its identity. Throws `AppError` only:
 * `AUTH_TOKEN_EXPIRED` (the sync client re-mints via `/api/v1/auth/token`)
 * or `AUTH_UNAUTHENTICATED` (signature/audience/shape failures — uniform on
 * purpose, no oracle).
 */
export async function verifyDeviceToken(
  token: string,
): Promise<DeviceTokenContext> {
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, signingSecret(), {
      audience: DEVICE_TOKEN_AUDIENCE,
      algorithms: ["HS256"],
    }));
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      throw new AppError(
        "AUTH_TOKEN_EXPIRED",
        "Sync token has expired — request a new one.",
        401,
        { cause: error },
      );
    }
    throw new AppError("AUTH_UNAUTHENTICATED", "Invalid sync token.", 401, {
      cause: error,
    });
  }

  const parsed = claimsSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AppError("AUTH_UNAUTHENTICATED", "Invalid sync token.", 401, {
      cause: parsed.error,
    });
  }

  const claims = parsed.data;
  const deviceId = claims.deviceId ?? claims.did;
  return {
    userId: claims.userId,
    instituteId: claims.instituteId,
    role: claims.role,
    ...(deviceId !== undefined ? { deviceId } : {}),
    scopeVersion: claims.scopeVersion,
    permissionsVersion: claims.pv,
    sessionId: claims.sid,
    jti: claims.jti,
  };
}
