import { SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "@/lib/errors";

// env is lazily parsed once per module registry — set required vars before
// any import under test touches it.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";
  process.env.DIRECT_URL ??= "postgresql://test:test@localhost:5432/test";
  process.env.AUTH_SECRET = "unit-test-auth-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "unit-test-cron-secret";
});

import {
  DEVICE_TOKEN_AUDIENCE,
  DEVICE_TOKEN_TTL_SECONDS,
  mintDeviceToken,
  verifyDeviceToken,
} from "@/server/auth/device-token";

const MINT_INPUT = {
  userId: "user-1",
  instituteId: "inst-1",
  role: "admin" as const,
  sessionId: "sid-1",
  permissionsVersion: "pv-hash",
  scopeVersion: 3,
  deviceId: "device-1",
};

function secret(value = "unit-test-auth-secret"): Uint8Array {
  return new TextEncoder().encode(value);
}

async function craftToken(options: {
  audience?: string;
  expiresAt?: Date;
  key?: string;
  payload?: Record<string, unknown>;
}): Promise<string> {
  return new SignJWT({
    userId: "user-1",
    instituteId: "inst-1",
    role: "admin",
    scopeVersion: 1,
    pv: "pv",
    sid: "sid-1",
    ...options.payload,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject("user-1")
    .setAudience(options.audience ?? DEVICE_TOKEN_AUDIENCE)
    .setJti("jti-1")
    .setIssuedAt()
    .setExpirationTime(options.expiresAt ?? new Date(Date.now() + 60_000))
    .sign(secret(options.key));
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<void> {
  const error = await promise.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe(code);
  expect((error as AppError).status).toBe(status);
}

describe("device token mint → verify", () => {
  it("round-trips the 04 §1.6 claim set", async () => {
    const before = Date.now();
    const { token, expiresAt } = await mintDeviceToken(MINT_INPUT);
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + DEVICE_TOKEN_TTL_SECONDS * 1000 - 1000,
    );

    const device = await verifyDeviceToken(token);
    expect(device).toMatchObject({
      userId: "user-1",
      instituteId: "inst-1",
      role: "admin",
      deviceId: "device-1",
      scopeVersion: 3,
      permissionsVersion: "pv-hash",
      sessionId: "sid-1",
    });
    expect(device.jti).toBeTruthy();
  });

  it("supports deviceless tokens and null instituteId (super_admin)", async () => {
    const { token } = await mintDeviceToken({
      ...MINT_INPUT,
      role: "super_admin",
      instituteId: null,
      deviceId: undefined,
    });
    const device = await verifyDeviceToken(token);
    expect(device.instituteId).toBeNull();
    expect(device.deviceId).toBeUndefined();
    expect(device.role).toBe("super_admin");
  });

  it("accepts the short `did` claim name", async () => {
    const token = await craftToken({ payload: { did: "device-9" } });
    const device = await verifyDeviceToken(token);
    expect(device.deviceId).toBe("device-9");
  });
});

describe("verifyDeviceToken failures", () => {
  it("expired → AUTH_TOKEN_EXPIRED 401", async () => {
    const token = await craftToken({
      expiresAt: new Date(Date.now() - 60_000),
    });
    await expectAppError(verifyDeviceToken(token), "AUTH_TOKEN_EXPIRED", 401);
  });

  it("wrong audience → AUTH_UNAUTHENTICATED 401", async () => {
    const token = await craftToken({ audience: "app" });
    await expectAppError(verifyDeviceToken(token), "AUTH_UNAUTHENTICATED", 401);
  });

  it("wrong signing key → AUTH_UNAUTHENTICATED 401", async () => {
    const token = await craftToken({ key: "some-other-secret" });
    await expectAppError(verifyDeviceToken(token), "AUTH_UNAUTHENTICATED", 401);
  });

  it("tampered token → AUTH_UNAUTHENTICATED 401", async () => {
    const { token } = await mintDeviceToken(MINT_INPUT);
    const tampered = `${token.slice(0, -4)}AAAA`;
    await expectAppError(
      verifyDeviceToken(tampered),
      "AUTH_UNAUTHENTICATED",
      401,
    );
  });

  it("valid JWT with malformed claims → AUTH_UNAUTHENTICATED 401", async () => {
    const token = await craftToken({ payload: { role: "owner" } });
    await expectAppError(verifyDeviceToken(token), "AUTH_UNAUTHENTICATED", 401);
  });

  it("garbage input → AUTH_UNAUTHENTICATED 401", async () => {
    await expectAppError(
      verifyDeviceToken("not-a-jwt"),
      "AUTH_UNAUTHENTICATED",
      401,
    );
  });
});
