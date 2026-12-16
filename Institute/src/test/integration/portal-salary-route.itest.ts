import type { NextRequest } from "next/server";
import type { Session } from "next-auth";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { newId } from "@/lib/ids";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

// The route authenticates through the session DAL; the SESSION is mocked
// (route-factory.test.ts precedent) while everything below it — permission
// gate, tenant context, RLS transaction, the payroll service's (own) data
// scope and the PDF render — runs REAL against the container database.
vi.mock("@/server/auth/session", () => ({
  getSession: vi.fn(),
  requireSession: vi.fn(),
}));

import { requireSession } from "@/server/auth/session";
import { GET as salarySlipRoute } from "@/app/api/v1/exports/salary-slips/[payslipId]/route";

/**
 * Portal salary self-access (07 §7.2 / 03 §10.2): a TEACHER session may
 * download their OWN paid payslip PDF through
 * `GET /api/v1/exports/salary-slips/{payslipId}` — and gets a 403 envelope
 * for a colleague's slip. This pins the route-level contract the portal's
 * download buttons rely on (the mirror lists own slips; the export route is
 * the authority).
 */

const INSTITUTE = "0197c700-0000-7000-8000-00000000000a";
const TEACHER_USER_A = "0197c700-0000-7000-8000-0000000000e1";
const TEACHER_A = "0197c700-0000-7000-8000-0000000000b1";
const TEACHER_B = "0197c700-0000-7000-8000-0000000000b2";
const SLIP_A = "0197c700-0000-7000-8000-0000000000f1";
const SLIP_B = "0197c700-0000-7000-8000-0000000000f2";

const FIX_HLC = "0000000000000-0000-FIX";

let superPool: Pool;

function teacherSession(): Session {
  return {
    user: {
      id: TEACHER_USER_A,
      name: "Sir Waqas",
      email: "waqas@portal.itest",
      role: "teacher",
      instituteId: INSTITUTE,
      instituteName: "Portal Institute",
      sessionId: "sid-portal-1",
      mustChangePassword: false,
      permissionsVersion: "pv-1",
    },
    accessExpiresAt: Date.now() + 15 * 60 * 1000,
    expires: new Date(Date.now() + 60_000).toISOString(),
  };
}

function request(payslipId: string): [NextRequest, { params: Promise<Record<string, string>> }] {
  return [
    new Request(
      `http://test.local/api/v1/exports/salary-slips/${payslipId}`,
    ) as unknown as NextRequest,
    { params: Promise.resolve({ payslipId }) },
  ];
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Portal Institute', 'portal-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, row_version, hlc,
                                     created_at, updated_at, version)
     VALUES ($1, $2, 1, $3, $4, $4, 1)`,
    [newId(), INSTITUTE, FIX_HLC, now],
  );
  await superPool.query(
    `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                        created_at, updated_at, version)
     VALUES ($1, $2, 'teacher'::user_role, 'waqas@portal.itest', 'x', 'Sir Waqas', $3, $3, 1)`,
    [TEACHER_USER_A, INSTITUTE, now],
  );
  for (const [id, name, userId] of [
    [TEACHER_A, "Sir Waqas", TEACHER_USER_A],
    [TEACHER_B, "Miss Hina", null],
  ] as const) {
    await superPool.query(
      `INSERT INTO teachers (id, institute_id, user_id, full_name, gender,
                             joining_date, monthly_salary_paisa, employment_status,
                             row_version, hlc, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, 'male', '2025-03-01', 4000000, 'active'::employment_status,
               1, $5, $6, $6, 1)`,
      [id, INSTITUTE, userId, name, FIX_HLC, now],
    );
  }
  // Two PAID slips for July — one per teacher (no voucher link needed; the
  // slip renders from its own figures).
  for (const [id, teacherId] of [
    [SLIP_A, TEACHER_A],
    [SLIP_B, TEACHER_B],
  ] as const) {
    await superPool.query(
      `INSERT INTO salary_payslips (id, institute_id, teacher_id, period,
          gross_paisa, allowances_paisa, deductions_paisa, net_paisa,
          status, paid_at, row_version, hlc, created_at, updated_at, version)
       VALUES ($1, $2, $3, '2026-07-01', 4000000, 0, 0, 4000000,
               'paid'::payslip_status, $4, 1, $5, $4, $4, 1)`,
      [id, INSTITUTE, teacherId, now, FIX_HLC],
    );
  }
});

afterAll(async () => {
  await superPool.end();
});

describe("salary-slips export route: teacher (own) scope", () => {
  it("teacher session → OWN paid payslip renders as a PDF (200)", async () => {
    vi.mocked(requireSession).mockResolvedValue(teacherSession());
    const response = await salarySlipRoute(...request(SLIP_A));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });

  it("teacher session → a COLLEAGUE's payslip is refused (403 envelope)", async () => {
    vi.mocked(requireSession).mockResolvedValue(teacherSession());
    const response = await salarySlipRoute(...request(SLIP_B));
    expect(response.status).toBe(403);
    const envelope = (await response.json()) as {
      error: { code: string };
    };
    expect(envelope.error.code).toBe("PERM_FORBIDDEN");
  });
});
