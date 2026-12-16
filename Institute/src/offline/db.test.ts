import { describe, expect, it } from "vitest";
import { toRowVersionString } from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  getSyncState,
  hasStorageSentinel,
  INFRA_STORES_V1,
  INFRA_TABLE_NAMES,
  LOCAL_MIGRATIONS,
  MIRROR_STORES_V1,
  MIRROR_TABLE_NAMES,
  mirrorTable,
  OFFLINE_SCHEMA,
  OFFLINE_SCHEMA_V1,
  offlineDbName,
  setSyncState,
} from "@/offline/db";
import { createTestDb } from "@/offline/test-kit";

describe("schema", () => {
  it("enumerates the Dexie stores EXACTLY per 05 §2.2", () => {
    // Transcribed verbatim from docs/architecture/05-offline-pwa.md §2.2 —
    // any drift between spec and code must fail here.
    expect(OFFLINE_SCHEMA_V1).toEqual({
      students: "id, admission_no, status",
      guardians: "id, student_id",
      student_phones: "id, student_id",
      enrollments: "id, student_id, [class_id+section_id+batch_id]",
      student_subjects: "id, enrollment_id",
      teachers: "id, employment_status",
      teacher_assignments: "id, teacher_id, [class_id+section_id+batch_id]",
      classes: "id",
      sections: "id, class_id",
      batches: "id",
      subjects: "id",
      attendance_sheets:
        "id, attendance_date, [class_id+section_id+batch_id+attendance_date], [sheet_type+attendance_date]",
      attendance_entries:
        "id, sheet_id, [sheet_id+student_id], [sheet_id+teacher_id]",
      mark_entries:
        "id, test_session_id, [test_session_id+student_id+subject_id]",
      fee_payments:
        "id, student_id, intended_invoice_id, collected_at, recorded_at, status",
      payment_voids: "id, payment_id",
      expense_vouchers: "id, expense_date, category_id",
      fee_invoices: "id, student_id, due_date, [student_id+status]",
      fee_invoice_items: "id, invoice_id",
      payment_allocations: "id, payment_id, invoice_id",
      fee_structures: "id",
      fee_structure_items: "id, fee_structure_id",
      student_fee_assignments: "id, enrollment_id",
      student_discounts: "id, student_id",
      late_fee_rules: "id",
      expense_categories: "id",
      academic_sessions: "id",
      class_schedules: "id, teacher_id",
      test_sessions: "id",
      tests: "id, test_session_id",
      grading_schemes: "id",
      grading_scheme_bands: "id, grading_scheme_id",
      salary_payslips: "id, teacher_id",
      announcements: "id, expires_at",
      announcement_targets: "id, announcement_id",
      institute_settings: "id",
      outbox: "++mutationId, status, nextAttemptAt, *entityIds",
      outbox_dead: "mutationId, *entityIds",
      sync_state: "key",
      session_cache: "key",
    });
  });

  it("splits 39 mirror stores (36 v1 + 3 teacher-satellite v2) and 4 infra stores", () => {
    expect(Object.keys(MIRROR_STORES_V1)).toHaveLength(36);
    expect(MIRROR_TABLE_NAMES).toHaveLength(39);
    expect(MIRROR_TABLE_NAMES).toEqual(
      expect.arrayContaining([
        "teacher_qualifications",
        "teacher_performance_notes",
        "teacher_salary_revisions",
      ]),
    );
    expect(INFRA_TABLE_NAMES).toEqual([
      "outbox",
      "outbox_dead",
      "sync_state",
      "session_cache",
    ]);
    expect(Object.keys(OFFLINE_SCHEMA_V1)).toHaveLength(40);
    expect(Object.keys(MIRROR_STORES_V1)).not.toContain("outbox");
    expect(Object.keys(INFRA_STORES_V1)).toHaveLength(4);
  });

  it("keeps CLIENT_SCHEMA_VERSION in lockstep with the migration chain", () => {
    const last = LOCAL_MIGRATIONS[LOCAL_MIGRATIONS.length - 1];
    expect(last?.version).toBe(CLIENT_SCHEMA_VERSION);
    const versions = LOCAL_MIGRATIONS.map((m) => m.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(new Set(versions).size).toBe(versions.length);
  });

  it("opens at CLIENT_SCHEMA_VERSION with every declared store", async () => {
    const db = createTestDb();
    await db.open();
    expect(db.verno).toBe(CLIENT_SCHEMA_VERSION);
    const tableNames = new Set(db.tables.map((table) => table.name));
    expect(tableNames).toEqual(new Set(Object.keys(OFFLINE_SCHEMA)));
    db.close();
  });
});

describe("naming", () => {
  it("namespaces the database per (institute, user) — 05 §2.1", () => {
    expect(offlineDbName({ instituteId: "inst-1", userId: "user-2" })).toBe(
      "ierp/inst-1/user-2",
    );
    expect(() => offlineDbName({ instituteId: "", userId: "u" })).toThrow(
      RangeError,
    );
    expect(() => offlineDbName({ instituteId: "i", userId: "" })).toThrow(
      RangeError,
    );
  });

  it("mirrorTable resolves a typed table by Postgres name", () => {
    const db = createTestDb();
    expect(mirrorTable(db, "students").name).toBe("students");
    expect(mirrorTable(db, "attendance_sheets").name).toBe(
      "attendance_sheets",
    );
  });
});

describe("sync_state singleton", () => {
  it("round-trips typed keys", async () => {
    const db = createTestDb();
    expect(await getSyncState(db, "cursor")).toBeUndefined();
    await setSyncState(db, "cursor", toRowVersionString(184223n));
    await setSyncState(db, "lastServerAck", 4102);
    await setSyncState(db, "pendingResetBuckets", ["students"]);
    expect(await getSyncState(db, "cursor")).toBe("184223");
    expect(await getSyncState(db, "lastServerAck")).toBe(4102);
    expect(await getSyncState(db, "pendingResetBuckets")).toEqual([
      "students",
    ]);
  });

  it("exposes the eviction sentinel (05 §2.4)", async () => {
    const db = createTestDb();
    expect(await hasStorageSentinel(db)).toBe(false);
    await setSyncState(db, "sentinel", true);
    expect(await hasStorageSentinel(db)).toBe(true);
  });
});
