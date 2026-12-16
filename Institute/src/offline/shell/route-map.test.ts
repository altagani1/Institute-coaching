// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import {
  matchShellRoute,
  normalizePathname,
  SHELL_ROUTES,
} from "@/offline/shell/route-map";

// The screens import next-auth's client hooks (usePermission fallback chain)
// and their features' Server Action boundary files (which Next compiles to
// RPC stubs, but vitest imports for real — dragging `next-auth`'s
// `next/server` import into the ESM graph, which Node cannot resolve).
// Stub both seams; the shell runs these screens without a network session.
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "unauthenticated" }),
  SessionProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: class {},
  after: () => undefined,
}));

/**
 * Route-map completeness + matching (05 §1.4: "a unit test asserts every map
 * entry resolves to a component and every offline-capable feature registers
 * its routes").
 */

describe("normalizePathname", () => {
  it("strips trailing slashes but keeps the root", () => {
    expect(normalizePathname("/students/")).toBe("/students");
    expect(normalizePathname("/")).toBe("/");
    expect(normalizePathname("")).toBe("/");
  });

  it("drops query strings and fragments", () => {
    expect(normalizePathname("/fees?tab=dues")).toBe("/fees");
    expect(normalizePathname("/attendance#today")).toBe("/attendance");
  });
});

describe("matchShellRoute", () => {
  it("matches literal routes", () => {
    expect(matchShellRoute("/dashboard")?.entry.pattern).toBe("/dashboard");
    expect(matchShellRoute("/attendance/staff")?.entry.pattern).toBe(
      "/attendance/staff",
    );
  });

  it("captures params on dynamic routes", () => {
    const match = matchShellRoute("/students/0198e0c1-abc");
    expect(match?.entry.pattern).toBe("/students/:studentId");
    expect(match?.params).toEqual({ studentId: "0198e0c1-abc" });

    const ledger = matchShellRoute("/fees/students/xyz");
    expect(ledger?.entry.pattern).toBe("/fees/students/:studentId");
    expect(ledger?.params).toEqual({ studentId: "xyz" });
  });

  it("prefers literal segments over params (map order)", () => {
    expect(matchShellRoute("/students/new")?.entry.pattern).toBe(
      "/students/new",
    );
  });

  it("decodes URI-encoded params", () => {
    expect(matchShellRoute("/students/a%20b")?.params).toEqual({
      studentId: "a b",
    });
  });

  it("normalizes before matching", () => {
    expect(matchShellRoute("/marks/")?.entry.pattern).toBe("/marks");
    expect(matchShellRoute("/fees?tab=collect")?.entry.pattern).toBe("/fees");
  });

  it("returns null for unmapped (online-only) surfaces", () => {
    // sync-decision §10 online-only list — the explainer owns these offline.
    for (const path of [
      "/",
      "/reports",
      "/question-bank",
      "/announcements",
      "/notifications",
      "/test-sessions",
      "/teachers",
      "/classes",
      "/fees/held",
      "/fees/structures",
      "/students/abc/extra",
      "/login",
    ]) {
      expect(matchShellRoute(path), path).toBeNull();
    }
  });
});

describe("SHELL_ROUTES coverage", () => {
  it("registers every offline-capable surface (sync-decision §10)", () => {
    const patterns = SHELL_ROUTES.map((entry) => entry.pattern);
    expect(patterns).toEqual(
      expect.arrayContaining([
        "/dashboard",
        // admissions, profile edits, student search
        "/students",
        "/students/new",
        "/students/:studentId",
        // attendance (student + teacher)
        "/attendance",
        "/attendance/staff",
        "/attendance/summary",
        // fee collection + ledger
        "/fees",
        "/fees/students/:studentId",
        // expense voucher entry
        "/expenses",
        // marks entry
        "/marks",
        // teacher portal (mirror-only composition)
        "/portal",
        "/portal/attendance",
        "/portal/students",
        "/portal/tests",
        "/portal/salary",
        "/portal/profile",
      ]),
    );
  });

  it("has no duplicate patterns", () => {
    const patterns = SHELL_ROUTES.map((entry) => entry.pattern);
    expect(new Set(patterns).size).toBe(patterns.length);
  });

  it("every entry lazy-loads to a component", async () => {
    for (const entry of SHELL_ROUTES) {
      const component = await entry.load();
      expect(typeof component, entry.pattern).toBe("function");
    }
  }, 30_000);
});
