import { describe, expect, it } from "vitest";

import { REPORT_CATALOG, reportMeta } from "@/lib/report-catalog";
import {
  getReportDefinition,
  REPORT_DEFINITIONS,
} from "@/server/services/reports/catalog";

/**
 * Contract pins for the export inventory (03 §10.2 + 08 §7.2): the
 * isomorphic metadata rows and the server definitions must cover each other
 * 1:1, and the binding facts of the catalog (key count, per-key formats,
 * role narrowing) must not drift silently.
 */

describe("report catalog coverage", () => {
  it("defines all 31 catalog keys, 1:1 with the metadata rows", () => {
    expect(REPORT_CATALOG).toHaveLength(31);
    expect(REPORT_DEFINITIONS).toHaveLength(31);
    const metaKeys = new Set(REPORT_CATALOG.map((meta) => meta.key));
    const defKeys = new Set(
      REPORT_DEFINITIONS.map((definition) => definition.meta.key),
    );
    expect(defKeys).toEqual(metaKeys);
  });

  it("keeps the 08 §7.2 / 03 §10.2 format contract per key", () => {
    const expectations: Record<string, string[]> = {
      "students-roster": ["xlsx", "csv", "pdf"],
      "student-profile": ["pdf"],
      "admissions-register": ["pdf", "xlsx"],
      admissions: ["xlsx", "csv", "pdf"],
      "teachers-directory": ["csv", "xlsx"],
      "teacher-workload": ["pdf", "xlsx"],
      "teacher-salary-history": ["pdf"],
      "timetable-section": ["pdf"],
      "timetable-teacher": ["pdf"],
      "capacity-utilization": ["csv", "xlsx"],
      "subject-allocations": ["pdf", "xlsx"],
      "attendance-absentees": ["pdf", "csv"],
      "attendance-register": ["pdf", "xlsx"],
      "attendance-student-statement": ["pdf"],
      "attendance-teacher-summary": ["xlsx"],
      "attendance-summary": ["xlsx", "csv", "pdf"],
      "teacher-attendance": ["xlsx", "pdf"],
      "fee-collection-daily": ["pdf", "xlsx", "csv"],
      "fee-collection-monthly": ["xlsx", "pdf"],
      "fee-outstanding": ["xlsx", "csv", "pdf"],
      "defaulters-aging": ["xlsx", "csv", "pdf"],
      "student-ledger": ["pdf", "csv"],
      "expense-by-category": ["pdf", "xlsx"],
      "expense-register": ["xlsx", "csv"],
      "salary-register": ["xlsx", "pdf"],
      "revenue-trend": ["pdf", "xlsx"],
      "profit-loss": ["pdf", "xlsx"],
      "test-results": ["pdf", "xlsx"],
      "session-gazette": ["pdf", "xlsx"],
      "top-students": ["pdf", "xlsx"],
      "report-cards": ["pdf"],
    };
    expect(Object.keys(expectations)).toHaveLength(31);
    for (const [key, formats] of Object.entries(expectations)) {
      expect(reportMeta(key)?.formats, key).toEqual(formats);
    }
  });

  it("narrows roles per ADR-5 row 13 (admin all; receptionist fees/admissions; teacher own-scope)", () => {
    for (const meta of REPORT_CATALOG) {
      expect(meta.roles, meta.key).toContain("admin");
    }
    const receptionistKeys = REPORT_CATALOG.filter((meta) =>
      meta.roles.includes("receptionist"),
    ).map((meta) => meta.key);
    expect(receptionistKeys.sort()).toEqual(
      [
        "admissions",
        "admissions-register",
        "defaulters-aging",
        "fee-collection-daily",
        "fee-collection-monthly",
        "fee-outstanding",
        "student-ledger",
        "student-profile",
        "students-roster",
      ].sort(),
    );
    const teacherKeys = REPORT_CATALOG.filter((meta) =>
      meta.roles.includes("teacher"),
    ).map((meta) => meta.key);
    expect(teacherKeys.sort()).toEqual(
      [
        "attendance-absentees",
        "attendance-register",
        "attendance-student-statement",
        "attendance-summary",
        "report-cards",
        "session-gazette",
        "teacher-salary-history",
        "test-results",
        "timetable-teacher",
        "top-students",
      ].sort(),
    );
  });

  it("every definition requires at least reports:read-compatible permissions", () => {
    for (const definition of REPORT_DEFINITIONS) {
      expect(
        definition.permissions.length,
        definition.meta.key,
      ).toBeGreaterThan(0);
    }
    expect(getReportDefinition("salary-register")?.permissions).toEqual([
      "teachers:read",
      "expenses:read",
    ]);
  });

  it("rejects malformed params through each key's schema", () => {
    const admissions = getReportDefinition("admissions-register");
    expect(() => admissions?.params.parse({})).toThrow();
    expect(() =>
      admissions?.params.parse({ from: "2026-02-30", to: "2026-03-01" }),
    ).toThrow();
    expect(
      admissions?.params.parse({ from: "2026-02-28", to: "2026-03-01" }),
    ).toEqual({ from: "2026-02-28", to: "2026-03-01" });

    const topStudents = getReportDefinition("top-students");
    const parsed = topStudents?.params.parse({
      sessionId: "0197fd00-0000-7000-8000-0000000000a1",
    }) as { limit: number };
    expect(parsed.limit).toBe(10);
    expect(() =>
      topStudents?.params.parse({
        sessionId: "0197fd00-0000-7000-8000-0000000000a1",
        limit: "0",
      }),
    ).toThrow();
  });
});
