import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "@/lib/errors";

vi.mock("@/server/auth/session", () => ({
  getSession: vi.fn(),
  requireSession: vi.fn(),
}));

const forbiddenSentinel = new Error("FORBIDDEN_INTERRUPT");
vi.mock("next/navigation", () => ({
  forbidden: vi.fn(() => {
    throw forbiddenSentinel;
  }),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(() =>
    Promise.resolve(new Headers({ "x-request-id": "req-test-1" })),
  ),
}));

import { forbidden } from "next/navigation";
import { requireSession } from "@/server/auth/session";
import {
  buildTenantContext,
  ensurePermission,
  requirePermission,
  tenantContextFromSession,
  type TenantContext,
} from "@/server/dal/context";

function makeSession(overrides?: {
  role?: Session["user"]["role"];
  instituteId?: string | null;
  onBehalfOf?: string;
}): Session {
  return {
    user: {
      id: "user-1",
      name: "Test User",
      email: "user@test.local",
      role: overrides?.role ?? "admin",
      instituteId:
        overrides?.instituteId === undefined ? "inst-1" : overrides.instituteId,
      instituteName: "Alfalah Academy",
      sessionId: "sid-1",
      mustChangePassword: false,
      permissionsVersion: "pv-1",
      ...(overrides?.onBehalfOf !== undefined
        ? { onBehalfOf: overrides.onBehalfOf }
        : {}),
    },
    accessExpiresAt: Date.now() + 15 * 60 * 1000,
    expires: new Date(Date.now() + 60_000).toISOString(),
  };
}

function makeCtx(role: TenantContext["role"] = "admin"): TenantContext {
  return {
    instituteId: "inst-1",
    userId: "user-1",
    role,
    requestId: "req-test-1",
  };
}

beforeEach(() => {
  vi.mocked(requireSession).mockReset();
  vi.mocked(forbidden).mockClear();
});

describe("buildTenantContext", () => {
  it("maps the session into a TenantContext with the proxy requestId", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession());
    const ctx = await buildTenantContext();
    expect(ctx).toEqual({
      instituteId: "inst-1",
      userId: "user-1",
      role: "admin",
      requestId: "req-test-1",
    });
  });

  it("propagates AUTH_UNAUTHENTICATED from requireSession", async () => {
    vi.mocked(requireSession).mockRejectedValue(
      new AppError("AUTH_UNAUTHENTICATED", "no session", 401),
    );
    await expect(buildTenantContext()).rejects.toMatchObject({
      code: "AUTH_UNAUTHENTICATED",
      status: 401,
    });
  });

  it("rejects tenant access for sessions without an institute (super_admin)", async () => {
    vi.mocked(requireSession).mockResolvedValue(
      makeSession({ role: "super_admin", instituteId: null }),
    );
    await expect(buildTenantContext()).rejects.toMatchObject({
      code: "TENANT_NO_CONTEXT",
      status: 403,
    });
  });
});

describe("tenantContextFromSession", () => {
  it("carries the impersonation claim into onBehalfOf", () => {
    const ctx = tenantContextFromSession(
      makeSession({ onBehalfOf: "super-admin-1" }),
      "req-9",
    );
    expect(ctx.onBehalfOf).toBe("super-admin-1");
    expect(ctx.requestId).toBe("req-9");
  });

  it("omits onBehalfOf when the claim is absent", () => {
    const ctx = tenantContextFromSession(makeSession(), "req-9");
    expect("onBehalfOf" in ctx).toBe(false);
  });
});

describe("requirePermission", () => {
  it("passes when the role holds the permission", () => {
    expect(() => requirePermission(makeCtx("admin"), "fees:approve")).not
      .toThrow();
    expect(() => requirePermission(makeCtx("teacher"), "attendance:update"))
      .not.toThrow();
  });

  it("throws PERM_FORBIDDEN (403) when the role lacks the permission", () => {
    // Receptionist cannot void payments (ADR-5 §3.3).
    let caught: unknown;
    try {
      requirePermission(makeCtx("receptionist"), "fees:approve");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PERM_FORBIDDEN");
    expect((caught as AppError).status).toBe(403);
  });

  it("denies teachers fee access (no fees:read in the matrix)", () => {
    expect(() => requirePermission(makeCtx("teacher"), "fees:read")).toThrow(
      AppError,
    );
  });

  it("denies super_admin standing tenant permissions (ADR-5)", () => {
    expect(() =>
      requirePermission(makeCtx("super_admin"), "students:read"),
    ).toThrow(AppError);
  });
});

describe("ensurePermission", () => {
  it("calls forbidden() on denial (RSC render surface)", () => {
    expect(() =>
      ensurePermission(makeCtx("receptionist"), "question-bank:read"),
    ).toThrow(forbiddenSentinel);
    expect(forbidden).toHaveBeenCalledTimes(1);
  });

  it("does not interrupt when permitted", () => {
    expect(() => ensurePermission(makeCtx("admin"), "reports:read")).not
      .toThrow();
    expect(forbidden).not.toHaveBeenCalled();
  });
});
