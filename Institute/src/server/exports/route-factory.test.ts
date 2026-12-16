import type { NextRequest } from "next/server";
import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ErrorEnvelope } from "@/lib/errors";
import type { Role } from "@/lib/permissions";

vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";
  process.env.DIRECT_URL ??= "postgresql://test:test@localhost:5432/test";
  process.env.AUTH_SECRET = "unit-test-auth-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET = "unit-test-cron-secret";
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

// Session graph mocked away (create-route.test.ts precedent).
vi.mock("@/server/auth/session", () => ({
  getSession: vi.fn(),
  requireSession: vi.fn(),
}));

// The factory's two DB touchpoints: institute meta + the audit transaction.
vi.mock("@/server/services/reports/shared", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/services/reports/shared")>();
  return {
    ...actual,
    loadInstituteMeta: vi.fn(() =>
      Promise.resolve({
        name: "Alfalah Academy",
        timezone: "Asia/Karachi",
        today: "2026-07-27",
      }),
    ),
  };
});

const auditCreate = vi.hoisted(() => vi.fn());
vi.mock("@/server/db/rls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/db/rls")>();
  return {
    ...actual,
    withTenantTransaction: vi.fn(
      (_ctx: unknown, fn: (tx: unknown) => unknown) =>
        Promise.resolve(fn({ auditLog: { create: auditCreate } })),
    ),
  };
});

import { requireSession } from "@/server/auth/session";
import { createExportRoute } from "@/server/exports/route-factory";
import type { TabularReport } from "@/server/exports/tabular";
import { resetRateLimitersForTests } from "@/server/http/rate-limit";
import type { ReportDefinition } from "@/server/services/reports/catalog";
import { GET as exportsRoute } from "@/app/api/v1/exports/[reportKey]/route";

function makeSession(role: Role = "admin"): Session {
  return {
    user: {
      id: "user-1",
      name: "Test User",
      email: "user@test.local",
      role,
      instituteId: "0197fd00-0000-7000-8000-00000000000a",
      instituteName: "Alfalah Academy",
      sessionId: "sid-1",
      mustChangePassword: false,
      permissionsVersion: "pv-1",
    },
    accessExpiresAt: Date.now() + 15 * 60 * 1000,
    expires: new Date(Date.now() + 60_000).toISOString(),
  };
}

function makeRequest(url: string): NextRequest {
  return new Request(url) as unknown as NextRequest;
}

function routeContext(reportKey: string) {
  return { params: Promise.resolve({ reportKey }) };
}

async function envelope(response: Response): Promise<ErrorEnvelope> {
  return (await response.json()) as ErrorEnvelope;
}

const SAMPLE_REPORT: TabularReport = {
  key: "unit-sample",
  title: "Unit sample",
  sections: [
    {
      columns: [{ header: "Name" }, { header: "Amount", kind: "money" }],
      rows: [["Ahmed, Khan", 123450n]],
    },
  ],
};

function syntheticDefinition(
  overrides?: Partial<ReportDefinition["meta"]>,
): ReportDefinition {
  return {
    meta: {
      key: "unit-sample",
      name: "Unit sample",
      description: "test-only",
      group: "finance",
      formats: ["csv", "xlsx"],
      roles: ["admin"],
      params: [],
      ...overrides,
    },
    permissions: ["reports:read"],
    params: z.object({ classId: z.uuid().optional() }),
    resolve: () => Promise.resolve(SAMPLE_REPORT),
  };
}

beforeEach(() => {
  vi.mocked(requireSession).mockReset();
  auditCreate.mockReset();
  resetRateLimitersForTests();
});

describe("exports [reportKey] route", () => {
  it("returns 404 RPT_UNKNOWN_REPORT for keys outside the catalog", async () => {
    const response = await exportsRoute(
      makeRequest("http://test.local/api/v1/exports/not-a-report"),
      routeContext("not-a-report"),
    );
    expect(response.status).toBe(404);
    expect((await envelope(response)).error.code).toBe("RPT_UNKNOWN_REPORT");
  });

  it("rejects missing required params with 400 before touching data", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("admin"));
    const response = await exportsRoute(
      makeRequest("http://test.local/api/v1/exports/admissions-register"),
      routeContext("admissions-register"),
    );
    expect(response.status).toBe(400);
    expect((await envelope(response)).error.code).toBe("VAL_INVALID_INPUT");
  });

  it("rejects a format the key does not offer", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("admin"));
    const response = await exportsRoute(
      makeRequest("http://test.local/api/v1/exports/report-cards?format=csv"),
      routeContext("report-cards"),
    );
    expect(response.status).toBe(400);
    const body = await envelope(response);
    expect(body.error.code).toBe("VAL_INVALID_INPUT");
    expect(body.error.details).toMatchObject({ formats: ["pdf"] });
  });

  it("denies a role outside the key's 08 §7.2 row (receptionist → profit-loss)", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("receptionist"));
    const response = await exportsRoute(
      makeRequest(
        "http://test.local/api/v1/exports/profit-loss?fromMonth=2026-01&toMonth=2026-06",
      ),
      routeContext("profit-loss"),
    );
    expect(response.status).toBe(403);
    expect((await envelope(response)).error.code).toBe("PERM_FORBIDDEN");
  });

  it("denies by base permission (teacher lacks fees:read)", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("teacher"));
    const response = await exportsRoute(
      makeRequest(
        "http://test.local/api/v1/exports/fee-collection-daily?date=2026-07-27",
      ),
      routeContext("fee-collection-daily"),
    );
    expect(response.status).toBe(403);
    expect((await envelope(response)).error.code).toBe("PERM_FORBIDDEN");
  });
});

describe("createExportRoute (factory)", () => {
  it("streams CSV with headers, audits the export, defaults the format", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("admin"));
    const route = createExportRoute(syntheticDefinition());
    const response = await route(
      makeRequest("http://test.local/api/v1/exports/unit-sample"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("content-disposition")).toContain(
      'filename="unit-sample-2026-07-27.csv"',
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");

    const text = await response.text();
    expect(text).toContain("Name,Amount");
    expect(text).toContain('"Ahmed, Khan",1234.50');

    expect(auditCreate).toHaveBeenCalledTimes(1);
    const call = auditCreate.mock.calls[0]?.[0] as {
      data: { action: string; entityId: string | null; after: { reportKey: string } };
    };
    expect(call.data.action).toBe("reports.export.generated");
    // entity_id is a uuid column — report keys ride in `after.reportKey`.
    expect(call.data.entityId).toBeNull();
    expect(call.data.after.reportKey).toBe("unit-sample");
  });

  it("rejects invalid param VALUES via the key's Zod schema", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("admin"));
    const route = createExportRoute(syntheticDefinition());
    const response = await route(
      makeRequest(
        "http://test.local/api/v1/exports/unit-sample?classId=not-a-uuid",
      ),
    );
    expect(response.status).toBe(400);
    expect((await envelope(response)).error.code).toBe("VAL_INVALID_INPUT");
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it("negotiates xlsx and streams a workbook", async () => {
    vi.mocked(requireSession).mockResolvedValue(makeSession("admin"));
    const route = createExportRoute(syntheticDefinition());
    const response = await route(
      makeRequest("http://test.local/api/v1/exports/unit-sample?format=xlsx"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("spreadsheetml");
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.length).toBeGreaterThan(500);
    expect(body.subarray(0, 2).toString("latin1")).toBe("PK");
  });

  it("requires a session (401 unauthenticated)", async () => {
    const { AppError } = await import("@/lib/errors");
    vi.mocked(requireSession).mockRejectedValue(
      new AppError("AUTH_UNAUTHENTICATED", "Sign in.", 401),
    );
    const route = createExportRoute(syntheticDefinition());
    const response = await route(
      makeRequest("http://test.local/api/v1/exports/unit-sample"),
    );
    expect(response.status).toBe(401);
  });
});
