import type { NextRequest } from "next/server";
import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { AppError, type ErrorEnvelope } from "@/lib/errors";

// env is lazily parsed once per module registry — set required vars before
// any import under test touches it.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";
  process.env.DIRECT_URL ??= "postgresql://test:test@localhost:5432/test";
  process.env.AUTH_SECRET = "unit-test-auth-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET = "unit-test-cron-secret";
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  delete process.env.QSTASH_NEXT_SIGNING_KEY;
});

// The session module pulls the whole Auth.js graph — mock it away.
vi.mock("@/server/auth/session", () => ({
  getSession: vi.fn(),
  requireSession: vi.fn(),
}));

import { requireSession } from "@/server/auth/session";
import { mintDeviceToken } from "@/server/auth/device-token";
import { createRoute } from "@/server/http/create-route";
import { resetRateLimitersForTests } from "@/server/http/rate-limit";

function makeSession(overrides?: {
  role?: Session["user"]["role"];
  sessionId?: string;
}): Session {
  return {
    user: {
      id: "user-1",
      name: "Test User",
      email: "user@test.local",
      role: overrides?.role ?? "admin",
      instituteId: "inst-1",
      instituteName: "Alfalah Academy",
      sessionId: overrides?.sessionId ?? "sid-1",
      mustChangePassword: false,
      permissionsVersion: "pv-1",
    },
    accessExpiresAt: Date.now() + 15 * 60 * 1000,
    expires: new Date(Date.now() + 60_000).toISOString(),
  };
}

function makeRequest(
  url = "http://test.local/api/v1/things",
  init?: RequestInit,
): NextRequest {
  return new Request(url, init) as unknown as NextRequest;
}

async function envelope(response: Response): Promise<ErrorEnvelope> {
  return (await response.json()) as ErrorEnvelope;
}

beforeEach(() => {
  vi.mocked(requireSession).mockReset();
  resetRateLimitersForTests();
});

describe("public mode", () => {
  it("serializes handler JSON, echoes x-request-id, awaits params", async () => {
    const route = createRoute({
      auth: "public",
      handler: ({ params, requestId }) => ({ id: params.id, requestId }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/things/42", {
        headers: { "x-request-id": "req-abc" },
      }),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("req-abc");
    expect(await response.json()).toEqual({ id: "42", requestId: "req-abc" });
  });

  it("passes a handler-built Response through untouched", async () => {
    const route = createRoute({
      auth: "public",
      handler: () => new Response("csv,data", { status: 201 }),
    });
    const response = await route(makeRequest());
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("csv,data");
  });

  it("maps undefined handler results to 204", async () => {
    const route = createRoute({ auth: "public", handler: () => undefined });
    const response = await route(makeRequest());
    expect(response.status).toBe(204);
  });
});

describe("session mode", () => {
  it("401 AUTH_UNAUTHENTICATED envelope without a session", async () => {
    vi.mocked(requireSession).mockRejectedValue(
      new AppError("AUTH_UNAUTHENTICATED", "Sign in.", 401),
    );
    const route = createRoute({
      auth: "session",
      handler: () => ({ ok: true }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/x", {
        headers: { "x-request-id": "req-1" },
      }),
    );
    expect(response.status).toBe(401);
    const body = await envelope(response);
    expect(body.error.code).toBe("AUTH_UNAUTHENTICATED");
    expect(body.error.requestId).toBe("req-1");
  });

  it("hands the session to the handler", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession());
    const route = createRoute({
      auth: "session",
      handler: ({ session }) => ({ userId: session.user.id }),
    });
    const response = await route(makeRequest());
    expect(await response.json()).toEqual({ userId: "user-1" });
  });

  it("permission: allowed role passes, lacking role gets 403 PERM_FORBIDDEN", async () => {
    const route = createRoute({
      auth: "session",
      permission: "fees:approve",
      handler: () => ({ ok: true }),
    });

    vi.mocked(requireSession).mockResolvedValue(makeSession({ role: "admin" }));
    expect((await route(makeRequest())).status).toBe(200);

    vi.mocked(requireSession).mockResolvedValue(
      makeSession({ role: "receptionist" }),
    );
    const denied = await route(makeRequest());
    expect(denied.status).toBe(403);
    expect((await envelope(denied)).error.code).toBe("PERM_FORBIDDEN");
  });
});

describe("device-jwt mode", () => {
  const mint = () =>
    mintDeviceToken({
      userId: "user-1",
      instituteId: "inst-1",
      role: "teacher",
      sessionId: "sid-1",
      permissionsVersion: "pv-1",
      scopeVersion: 2,
      deviceId: "device-1",
    });

  it("401 without a bearer token", async () => {
    const route = createRoute({
      auth: "device-jwt",
      handler: () => ({ ok: true }),
    });
    const response = await route(makeRequest());
    expect(response.status).toBe(401);
    expect((await envelope(response)).error.code).toBe("AUTH_UNAUTHENTICATED");
  });

  it("verifies the token and hands claims to the handler", async () => {
    const { token } = await mint();
    const route = createRoute({
      auth: "device-jwt",
      handler: ({ device }) => ({
        userId: device.userId,
        deviceId: device.deviceId,
        scopeVersion: device.scopeVersion,
      }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/sync/push", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(await response.json()).toEqual({
      userId: "user-1",
      deviceId: "device-1",
      scopeVersion: 2,
    });
  });

  it("garbage token → 401 AUTH_UNAUTHENTICATED", async () => {
    const route = createRoute({
      auth: "device-jwt",
      handler: () => ({ ok: true }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/sync/push", {
        headers: { authorization: "Bearer nope" },
      }),
    );
    expect(response.status).toBe(401);
    expect((await envelope(response)).error.code).toBe("AUTH_UNAUTHENTICATED");
  });

  it("enforces permission against the token role", async () => {
    const { token } = await mint(); // teacher
    const route = createRoute({
      auth: "device-jwt",
      permission: "fees:approve", // teachers have no fees permissions
      handler: () => ({ ok: true }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/sync/push", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(403);
  });
});

describe("cron-secret mode", () => {
  const route = createRoute({
    auth: "cron-secret",
    handler: () => ({ ticked: true }),
  });

  it("accepts the CRON_SECRET bearer", async () => {
    const response = await route(
      makeRequest("http://test.local/api/v1/cron/x", {
        headers: { authorization: "Bearer unit-test-cron-secret" },
      }),
    );
    expect(response.status).toBe(200);
  });

  it("rejects a wrong or missing secret uniformly (401)", async () => {
    for (const headers of [
      { authorization: "Bearer wrong" },
      {} as Record<string, string>,
    ]) {
      const response = await route(
        makeRequest("http://test.local/api/v1/cron/x", { headers }),
      );
      expect(response.status).toBe(401);
      expect((await envelope(response)).error.code).toBe(
        "AUTH_UNAUTHENTICATED",
      );
    }
  });
});

describe("qstash-signature mode", () => {
  const route = createRoute({
    auth: "qstash-signature",
    handler: () => ({ ok: true }),
  });

  it("501 INT_NOT_CONFIGURED when signing keys are absent", async () => {
    delete process.env.QSTASH_CURRENT_SIGNING_KEY;
    const response = await route(
      makeRequest("http://test.local/api/v1/jobs/x", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(response.status).toBe(501);
    expect((await envelope(response)).error.code).toBe("INT_NOT_CONFIGURED");
  });

  it("401 on a missing or invalid Upstash-Signature", async () => {
    process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_test_key_1";
    try {
      const missing = await route(
        makeRequest("http://test.local/api/v1/jobs/x", {
          method: "POST",
          body: "{}",
        }),
      );
      expect(missing.status).toBe(401);

      const invalid = await route(
        makeRequest("http://test.local/api/v1/jobs/x", {
          method: "POST",
          body: "{}",
          headers: { "upstash-signature": "not-a-real-signature" },
        }),
      );
      expect(invalid.status).toBe(401);
      expect((await envelope(invalid)).error.code).toBe(
        "AUTH_UNAUTHENTICATED",
      );
    } finally {
      delete process.env.QSTASH_CURRENT_SIGNING_KEY;
    }
  });
});

describe("validation", () => {
  it("parses body with the schema and passes typed output", async () => {
    const route = createRoute({
      auth: "public",
      body: z.object({ amountPaisa: z.number().int().nonnegative() }),
      handler: ({ body }) => ({ doubled: body.amountPaisa * 2 }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/x", {
        method: "POST",
        body: JSON.stringify({ amountPaisa: 500 }),
      }),
    );
    expect(await response.json()).toEqual({ doubled: 1000 });
  });

  it("schema failure → 400 VAL_INVALID_INPUT with issue paths", async () => {
    const route = createRoute({
      auth: "public",
      body: z.object({ amountPaisa: z.number() }),
      handler: () => ({ ok: true }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/x", {
        method: "POST",
        body: JSON.stringify({ amountPaisa: "abc" }),
      }),
    );
    expect(response.status).toBe(400);
    const body = await envelope(response);
    expect(body.error.code).toBe("VAL_INVALID_INPUT");
    expect(body.error.details).toMatchObject({
      issues: [{ path: "amountPaisa" }],
    });
  });

  it("malformed JSON → 400 VAL_INVALID_INPUT", async () => {
    const route = createRoute({
      auth: "public",
      body: z.object({}),
      handler: () => ({ ok: true }),
    });
    const response = await route(
      makeRequest("http://test.local/api/v1/x", {
        method: "POST",
        body: "{nope",
      }),
    );
    expect(response.status).toBe(400);
    expect((await envelope(response)).error.code).toBe("VAL_INVALID_INPUT");
  });

  it("query params parse with coercion (03 §1.4 policy)", async () => {
    const route = createRoute({
      auth: "public",
      query: z.object({ page: z.coerce.number().int().min(1) }),
      handler: ({ query }) => ({ page: query.page }),
    });
    const ok = await route(makeRequest("http://test.local/api/v1/x?page=3"));
    expect(await ok.json()).toEqual({ page: 3 });

    const bad = await route(
      makeRequest("http://test.local/api/v1/x?page=zero"),
    );
    expect(bad.status).toBe(400);
  });
});

describe("error mapping", () => {
  it("AppError → its status and code", async () => {
    const route = createRoute({
      auth: "public",
      handler: () => {
        throw new AppError(
          "FEE_RECEIPT_ALREADY_VOIDED",
          "Receipt was already voided.",
          409,
        );
      },
    });
    const response = await route(makeRequest());
    expect(response.status).toBe(409);
    expect((await envelope(response)).error.code).toBe(
      "FEE_RECEIPT_ALREADY_VOIDED",
    );
  });

  it("unexpected errors → 500 INT_UNEXPECTED without leaking internals", async () => {
    const route = createRoute({
      auth: "public",
      handler: () => {
        throw new Error("secret database hostname leaked?");
      },
    });
    const response = await route(makeRequest());
    expect(response.status).toBe(500);
    const body = await envelope(response);
    expect(body.error.code).toBe("INT_UNEXPECTED");
    expect(body.error.message).toBe("An unexpected error occurred.");
    expect(JSON.stringify(body)).not.toContain("hostname");
  });

  it("permission on an identity-less mode fails at definition time", () => {
    expect(() =>
      createRoute({
        auth: "cron-secret",
        // @ts-expect-error permission is not allowed without an identity
        permission: "reports:read",
        handler: () => undefined,
      }),
    ).toThrow(/requires auth mode/);
  });
});

describe("rate limiting", () => {
  it("session-scoped budget: 11th auth-token call → 429 + Retry-After", async () => {
    vi.mocked(requireSession).mockResolvedValue(
      makeSession({ sessionId: "sid-rl" }),
    );
    const route = createRoute({
      auth: "session",
      rateLimit: "auth-token",
      handler: () => ({ ok: true }),
    });

    for (let i = 0; i < 10; i += 1) {
      expect((await route(makeRequest())).status).toBe(200);
    }
    const blocked = await route(makeRequest());
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toMatch(/^\d+$/);
    expect((await envelope(blocked)).error.code).toBe("RATE_LIMITED");

    // A different session has its own budget.
    vi.mocked(requireSession).mockResolvedValue(
      makeSession({ sessionId: "sid-other" }),
    );
    expect((await route(makeRequest())).status).toBe(200);
  });
});
