import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  SYNC_TABLES,
  bucketTablesForRole,
  scopeWhereFor,
  syncTableConfig,
  type ScopeContext,
} from "@/server/services/sync/buckets";
import { buildTeacherScope } from "@/server/dal/teacher-scope";

/**
 * The role→bucket table is NORMATIVE (sync-decision §5). These tests pin the
 * catalog to the Prisma datamodel and the spec's exclusions.
 */

const modelsByName = new Map(
  Prisma.dmmf.datamodel.models.map((m) => [m.name, m]),
);

function ctxFor(teacher: ScopeContext["teacher"]): ScopeContext {
  return { instituteId: "inst", userId: "user", teacher };
}

describe("SYNC_TABLES catalog", () => {
  it("covers every entry with a real Prisma model whose @@map matches", () => {
    for (const config of SYNC_TABLES) {
      const model = modelsByName.get(config.model);
      expect(model, `model ${config.model}`).toBeDefined();
      expect(model?.dbName ?? model?.name, config.table).toBe(config.table);
    }
  });

  it("has unique tables and the ratified catalog count (37 + 3 teacher-satellite tables)", () => {
    // Stage C shipped the 02 §catalog 37; the teachers module ratified
    // teacher_qualifications / teacher_performance_notes /
    // teacher_salary_revisions into the whitelist (07 §4, open question
    // resolved) — 40 synced tables total.
    const tables = SYNC_TABLES.map((c) => c.table);
    expect(new Set(tables).size).toBe(tables.length);
    expect(tables).toHaveLength(40);
  });

  it("softDelete flags mirror the models' deletedAt columns", () => {
    for (const config of SYNC_TABLES) {
      const model = modelsByName.get(config.model);
      const hasDeletedAt =
        model?.fields.some((f) => f.name === "deletedAt") ?? false;
      expect(hasDeletedAt, config.table).toBe(config.softDelete);
    }
  });

  it("every synced table carries the §3.1 sync columns", () => {
    for (const config of SYNC_TABLES) {
      const fields = new Set(
        modelsByName.get(config.model)?.fields.map((f) => f.name),
      );
      for (const required of ["id", "instituteId", "version", "rowVersion", "hlc"]) {
        expect(fields.has(required), `${config.table}.${required}`).toBe(true);
      }
    }
  });
});

describe("role buckets (spec §5 exclusions)", () => {
  it("admin gets every synced table", () => {
    expect(bucketTablesForRole("admin")).toHaveLength(SYNC_TABLES.length);
  });

  it("teacher gets NO fee/expense transaction tables", () => {
    const teacherTables = new Set(bucketTablesForRole("teacher"));
    for (const excluded of [
      "fee_invoices",
      "fee_invoice_items",
      "fee_payments",
      "payment_allocations",
      "payment_voids",
      "expense_vouchers",
      "expense_categories",
      "student_fee_assignments",
      "student_discounts",
      "finance_periods",
    ]) {
      expect(teacherTables.has(excluded), excluded).toBe(false);
    }
    // ...but the all-roles reference set is present.
    for (const included of ["classes", "subjects", "fee_structures", "institute_settings"]) {
      expect(teacherTables.has(included), included).toBe(true);
    }
  });

  it("teacher-satellite tables: teacher gets own qualifications (portal stage widening); notes/revisions stay admin-only", () => {
    const teacher = new Set(bucketTablesForRole("teacher"));
    expect(teacher.has("teacher_qualifications")).toBe(true);
    for (const excluded of [
      "teacher_performance_notes",
      "teacher_salary_revisions",
    ]) {
      expect(teacher.has(excluded), `teacher:${excluded}`).toBe(false);
    }
    const receptionist = new Set(bucketTablesForRole("receptionist"));
    for (const excluded of [
      "teacher_qualifications",
      "teacher_performance_notes",
      "teacher_salary_revisions",
    ]) {
      expect(receptionist.has(excluded), `receptionist:${excluded}`).toBe(false);
    }
    const admin = new Set(bucketTablesForRole("admin"));
    for (const included of [
      "teacher_qualifications",
      "teacher_performance_notes",
      "teacher_salary_revisions",
    ]) {
      expect(admin.has(included), included).toBe(true);
    }
  });

  it("receptionist gets NO marks/salary/teacher tables but full students+fees", () => {
    const rec = new Set(bucketTablesForRole("receptionist"));
    for (const excluded of [
      "mark_entries",
      "test_sessions",
      "tests",
      "salary_payslips",
      "teachers",
      "teacher_assignments",
      "grading_schemes",
      "grading_scheme_bands",
    ]) {
      expect(rec.has(excluded), excluded).toBe(false);
    }
    for (const included of ["students", "guardians", "fee_payments", "expense_vouchers", "attendance_sheets"]) {
      expect(rec.has(included), included).toBe(true);
    }
  });

  it("receptionist attendance is student sheets only", () => {
    const sheets = syncTableConfig("attendance_sheets");
    expect(sheets).toBeDefined();
    if (sheets === undefined) return;
    expect(scopeWhereFor(sheets, "receptionist", ctxFor(null))).toEqual({
      sheetType: "student",
    });
  });

  it("teacher scopes narrow to assigned groups; empty scope matches nothing", () => {
    const enrollments = syncTableConfig("enrollments");
    expect(enrollments).toBeDefined();
    if (enrollments === undefined) return;

    const empty = scopeWhereFor(
      enrollments,
      "teacher",
      ctxFor(buildTeacherScope(null, [])),
    );
    expect(empty).toEqual({ id: { in: [] } });

    const scoped = scopeWhereFor(
      enrollments,
      "teacher",
      ctxFor(
        buildTeacherScope("t1", [
          { classId: "c1", sectionId: "s1", batchId: "b1", subjectId: "x1" },
          // Same triple under another subject must dedupe.
          { classId: "c1", sectionId: "s1", batchId: "b1", subjectId: "x2" },
        ]),
      ),
    );
    expect(scoped).toEqual({
      OR: [{ classId: "c1", sectionId: "s1", batchId: "b1" }],
    });
  });

  it("teacher fee_payments scope is excluded entirely (null)", () => {
    const feePayments = syncTableConfig("fee_payments");
    expect(feePayments).toBeDefined();
    if (feePayments === undefined) return;
    expect(scopeWhereFor(feePayments, "teacher", ctxFor(null))).toBeNull();
  });
});
