import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import type { TenantContext } from "@/server/db/tenant";
import {
  closeBatch,
  deleteSection,
  placeScheduleSlot,
  removeScheduleSlot,
  setCurrentSession,
} from "@/server/services/academic/classes.service";
import {
  assignTeacher,
  deleteSubject,
  endAssignment,
} from "@/server/services/academic/subjects.service";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * Classes/subjects module integration (07 §1–§2, 03 §10.2): the ONLINE-ONLY
 * service write paths against real Postgres with RLS live — timetable clash
 * rules (with the 02 §3.7 EXCLUDE constraints as backstop), batch lifecycle,
 * the single-current session flip, teacher-assignment scope bumps
 * (`sync_scope_versions`), delete guards, and stamp.ts/audit obligations.
 *
 * Tests are ORDER-DEPENDENT (the fixture rows are the running state) —
 * vitest runs them serially within the file.
 */

const INSTITUTE = "0197c200-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197c200-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197c200-0000-7000-8000-0000000000e2";

const SESSION_1 = newId();
const SESSION_2 = newId();
const BATCH_1 = newId();
const BATCH_2 = newId();
const CLASS_9 = newId();
const SECTION_A = newId();
const SECTION_B = newId();
const SUBJECT_PHY = newId();
const SUBJECT_CHM = newId();
const SUBJECT_BIO = newId();
const TEACHER = newId();
const SEED_ASSIGNMENT = newId();
const STUDENT = newId();

const FIX_HLC = "0000000000000-0000-FIX";
/** Seeded counter value — service writes must allocate ABOVE this. */
const SEED_ROW_VERSION = 100;

let superPool: Pool;

const adminCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_academic_admin",
};
const teacherCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: TEACHER_USER,
  role: "teacher",
  requestId: "req_academic_teacher",
};

async function expectAppError(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error("expected an AppError, but the call succeeded");
}

async function scopeVersionOf(userId: string): Promise<number | undefined> {
  const result = await superPool.query(
    "SELECT scope_version FROM sync_scope_versions WHERE user_id = $1",
    [userId],
  );
  return (result.rows[0] as { scope_version: number } | undefined)
    ?.scope_version;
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
     VALUES ($1, 'Academic Institute', 'academic-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, $2, 1)`,
    [INSTITUTE, SEED_ROW_VERSION],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@academic.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@academic.itest", "Khalid Mehmood"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }

  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date,
                                    is_current, created_at, updated_at, version,
                                    row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', true, $3, $3, 1, 1, $4),
            ($5, $2, '2027-28', '2027-04-01', '2028-03-31', false, $3, $3, 1, 2, $4)`,
    [SESSION_1, INSTITUTE, now, FIX_HLC, SESSION_2],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active', $4, $4, 1, 3, $5),
            ($6, $2, $7, '2027-28', 'active', $4, $4, 1, 4, $5)`,
    [BATCH_1, INSTITUTE, SESSION_1, now, FIX_HLC, BATCH_2, SESSION_2],
  );
  await superPool.query(
    `INSERT INTO classes (id, institute_id, name, level_order, created_at,
                          updated_at, version, row_version, hlc)
     VALUES ($1, $2, '9th', 11, $3, $3, 1, 5, $4)`,
    [CLASS_9, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                           created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'A', 40, $4, $4, 1, 6, $5),
            ($6, $2, $3, 'B', 40, $4, $4, 1, 7, $5)`,
    [SECTION_A, INSTITUTE, CLASS_9, now, FIX_HLC, SECTION_B],
  );
  await superPool.query(
    `INSERT INTO subjects (id, institute_id, name, code, created_at, updated_at,
                           version, row_version, hlc)
     VALUES ($1, $2, 'Physics', 'PHY', $3, $3, 1, 8, $4),
            ($5, $2, 'Chemistry', 'CHM', $3, $3, 1, 9, $4),
            ($6, $2, 'Biology', 'BIO', $3, $3, 1, 10, $4)`,
    [SUBJECT_PHY, INSTITUTE, now, FIX_HLC, SUBJECT_CHM, SUBJECT_BIO],
  );
  await superPool.query(
    `INSERT INTO teachers (id, institute_id, user_id, full_name, gender,
                           joining_date, employment_status, created_at,
                           updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'Khalid Mehmood', 'male', '2024-04-01', 'active',
             $4, $4, 1, 11, $5)`,
    [TEACHER, INSTITUTE, TEACHER_USER, now, FIX_HLC],
  );
  // Khalid teaches Physics to 9th A in batch 1 (the assignment-hint fixture).
  await superPool.query(
    `INSERT INTO teacher_assignments (id, institute_id, teacher_id, subject_id,
                                      class_id, section_id, batch_id, created_at,
                                      updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 1, 12, $9)`,
    [SEED_ASSIGNMENT, INSTITUTE, TEACHER, SUBJECT_PHY, CLASS_9, SECTION_A, BATCH_1, now, FIX_HLC],
  );
  // One actively-enrolled student in 9th A / batch 1 (delete + close guards).
  await superPool.query(
    `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                           updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Sana Tariq', 'female', $3, $3, 1, 13, $4)`,
    [STUDENT, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id,
                              batch_id, status, created_at, updated_at, version,
                              row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $7, 1, 14, $8)`,
    [newId(), INSTITUTE, STUDENT, CLASS_9, SECTION_A, BATCH_1, now, FIX_HLC],
  );
});

afterAll(async () => {
  await superPool.end();
});

const SLOT_1 = newId();

describe("timetable service (07 §1.2 builder rules)", () => {
  it("places a slot with stamp.ts columns and a sync-visible row_version + audit", async () => {
    const placed = await placeScheduleSlot(adminCtx, {
      slotId: SLOT_1,
      classId: CLASS_9,
      sectionId: SECTION_A,
      batchId: BATCH_1,
      subjectId: SUBJECT_PHY,
      teacherId: TEACHER,
      dayOfWeek: 1,
      startTime: "08:00",
      endTime: "08:45",
      room: "Room 1",
    });
    expect(placed).toEqual({ slotId: SLOT_1, alreadyExisted: false });

    const row = await superPool.query(
      `SELECT day_of_week, start_time::text AS start_time, version,
              row_version::int AS row_version, created_by
         FROM class_schedules WHERE id = $1`,
      [SLOT_1],
    );
    expect(row.rows[0]).toMatchObject({
      day_of_week: 1,
      start_time: "08:00:00",
      version: 1,
      created_by: ADMIN_USER,
    });
    // Allocated through institute_sync_counters — visible to pull cursors.
    expect(
      (row.rows[0] as { row_version: number }).row_version,
    ).toBeGreaterThan(SEED_ROW_VERSION);

    const audit = await superPool.query(
      `SELECT source FROM audit_logs
        WHERE institute_id = $1 AND action = 'classes.schedule.placed'`,
      [INSTITUTE],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0]).toMatchObject({ source: "online" });
  });

  it("replays idempotently on the client-minted slot id (03 §7.2)", async () => {
    const replay = await placeScheduleSlot(adminCtx, {
      slotId: SLOT_1,
      classId: CLASS_9,
      sectionId: SECTION_A,
      batchId: BATCH_1,
      subjectId: SUBJECT_PHY,
      teacherId: TEACHER,
      dayOfWeek: 1,
      startTime: "08:00",
      endTime: "08:45",
    });
    expect(replay).toEqual({ slotId: SLOT_1, alreadyExisted: true });
    const count = await superPool.query(
      "SELECT count(*)::int AS n FROM class_schedules WHERE id = $1",
      [SLOT_1],
    );
    expect((count.rows[0] as { n: number }).n).toBe(1);
  });

  it("rejects a section double-booking with CLS_SECTION_SLOT_CLASH", async () => {
    const error = await expectAppError(
      placeScheduleSlot(adminCtx, {
        slotId: newId(),
        classId: CLASS_9,
        sectionId: SECTION_A,
        batchId: BATCH_1,
        subjectId: SUBJECT_CHM,
        dayOfWeek: 1,
        startTime: "08:30",
        endTime: "09:15",
      }),
    );
    expect(error.code).toBe("CLS_SECTION_SLOT_CLASH");
    expect(error.status).toBe(409);
    expect(error.details).toEqual({ conflictingSlotId: SLOT_1 });
    expect(error.message).toContain("Physics");
  });

  it("rejects a teacher double-booked in ANOTHER section, naming who and where", async () => {
    const error = await expectAppError(
      placeScheduleSlot(adminCtx, {
        slotId: newId(),
        classId: CLASS_9,
        sectionId: SECTION_B, // different section, same teacher, same time
        batchId: BATCH_1,
        subjectId: SUBJECT_PHY,
        teacherId: TEACHER,
        dayOfWeek: 1,
        startTime: "08:15",
        endTime: "09:00",
        allowUnassignedTeacher: true, // isolate the double-booking rule
      }),
    );
    expect(error.code).toBe("CLS_TEACHER_SLOT_CLASH");
    expect(error.details).toEqual({ conflictingSlotId: SLOT_1 });
    // Friendly error: WHO is busy and WHERE (07 §1.2b).
    expect(error.message).toContain("Khalid Mehmood");
    expect(error.message).toContain("9th A");
    expect(error.message).toContain("08:00–08:45");
  });

  it("warns (overridably) when the teacher lacks the assignment — substitute periods are real", async () => {
    const input = {
      slotId: newId(),
      classId: CLASS_9,
      sectionId: SECTION_B,
      batchId: BATCH_1,
      subjectId: SUBJECT_CHM, // Khalid is only assigned Physics for 9th A
      teacherId: TEACHER,
      dayOfWeek: 2,
      startTime: "08:00",
      endTime: "08:45",
    };
    const warning = await expectAppError(placeScheduleSlot(adminCtx, input));
    expect(warning.code).toBe("CLS_TEACHER_NOT_ASSIGNED");
    expect(warning.details).toEqual({ canOverride: true });

    const placed = await placeScheduleSlot(adminCtx, {
      ...input,
      allowUnassignedTeacher: true,
    });
    expect(placed.alreadyExisted).toBe(false);
  });

  it("denies timetable edits to the teacher role (ADR-5 row 4)", async () => {
    const error = await expectAppError(
      placeScheduleSlot(teacherCtx, {
        slotId: newId(),
        classId: CLASS_9,
        sectionId: SECTION_A,
        batchId: BATCH_1,
        subjectId: SUBJECT_PHY,
        dayOfWeek: 3,
        startTime: "08:00",
        endTime: "08:45",
      }),
    );
    expect(error.code).toBe("PERM_FORBIDDEN");
  });

  it("removeScheduleSlot soft-deletes and frees the EXCLUDE window for re-placement", async () => {
    await removeScheduleSlot(adminCtx, { slotId: SLOT_1 });
    const removed = await superPool.query(
      "SELECT deleted_at, version FROM class_schedules WHERE id = $1",
      [SLOT_1],
    );
    expect(removed.rows[0]).toMatchObject({ version: 2 });
    expect(
      (removed.rows[0] as { deleted_at: Date | null }).deleted_at,
    ).not.toBeNull();

    // The partial EXCLUDE (WHERE deleted_at IS NULL) frees the window.
    const replaced = await placeScheduleSlot(adminCtx, {
      slotId: newId(),
      classId: CLASS_9,
      sectionId: SECTION_A,
      batchId: BATCH_1,
      subjectId: SUBJECT_PHY,
      teacherId: TEACHER,
      dayOfWeek: 1,
      startTime: "08:00",
      endTime: "08:45",
    });
    expect(replaced.alreadyExisted).toBe(false);
  });
});

describe("batch + session lifecycle (07 §1.2)", () => {
  it("refuses to close a batch with active enrollments", async () => {
    const error = await expectAppError(
      closeBatch(adminCtx, { batchId: BATCH_1 }),
    );
    expect(error.code).toBe("CLS_BATCH_HAS_ACTIVE_ENROLLMENTS");
    expect(error.details).toEqual({ activeEnrollments: 1 });
  });

  it("closes an empty batch and freezes its timetable", async () => {
    await closeBatch(adminCtx, { batchId: BATCH_2 });
    const row = await superPool.query(
      "SELECT status, version FROM batches WHERE id = $1",
      [BATCH_2],
    );
    expect(row.rows[0]).toMatchObject({ status: "closed", version: 2 });

    const frozen = await expectAppError(
      placeScheduleSlot(adminCtx, {
        slotId: newId(),
        classId: CLASS_9,
        sectionId: SECTION_A,
        batchId: BATCH_2,
        subjectId: SUBJECT_PHY,
        dayOfWeek: 1,
        startTime: "10:00",
        endTime: "10:45",
      }),
    );
    expect(frozen.code).toBe("CLS_BATCH_CLOSED");
  });

  it("setCurrentSession flips the single is_current flag atomically", async () => {
    await setCurrentSession(adminCtx, { sessionId: SESSION_2 });
    const rows = await superPool.query(
      `SELECT id, is_current FROM academic_sessions
        WHERE institute_id = $1 ORDER BY name`,
      [INSTITUTE],
    );
    expect(rows.rows).toEqual([
      { id: SESSION_1, is_current: false },
      { id: SESSION_2, is_current: true },
    ]);
  });
});

describe("teacher assignments (07 §2.3 — scope-version bumps)", () => {
  const NEW_ASSIGNMENT = newId();

  it("assignTeacher creates the row and bumps sync_scope_versions in the same tx", async () => {
    expect(await scopeVersionOf(TEACHER_USER)).toBeUndefined();

    await assignTeacher(adminCtx, {
      assignmentId: NEW_ASSIGNMENT,
      teacherId: TEACHER,
      subjectId: SUBJECT_CHM,
      classId: CLASS_9,
      sectionId: SECTION_B,
      batchId: BATCH_1,
    });

    const row = await superPool.query(
      "SELECT subject_id, section_id, version FROM teacher_assignments WHERE id = $1",
      [NEW_ASSIGNMENT],
    );
    expect(row.rows[0]).toMatchObject({
      subject_id: SUBJECT_CHM,
      section_id: SECTION_B,
      version: 1,
    });
    // The teacher's next pull answers resetBuckets (sync §5).
    expect(await scopeVersionOf(TEACHER_USER)).toBe(2);
  });

  it("rejects a duplicate live assignment (SUB_ASSIGNMENT_EXISTS)", async () => {
    const error = await expectAppError(
      assignTeacher(adminCtx, {
        assignmentId: newId(),
        teacherId: TEACHER,
        subjectId: SUBJECT_CHM,
        classId: CLASS_9,
        sectionId: SECTION_B,
        batchId: BATCH_1,
      }),
    );
    expect(error.code).toBe("SUB_ASSIGNMENT_EXISTS");
  });

  it("endAssignment soft-deletes and bumps the scope version again", async () => {
    await endAssignment(adminCtx, { assignmentId: NEW_ASSIGNMENT });
    const row = await superPool.query(
      "SELECT deleted_at FROM teacher_assignments WHERE id = $1",
      [NEW_ASSIGNMENT],
    );
    expect(
      (row.rows[0] as { deleted_at: Date | null }).deleted_at,
    ).not.toBeNull();
    expect(await scopeVersionOf(TEACHER_USER)).toBe(3);
  });
});

describe("delete guards (03 §10.2 catalog errors)", () => {
  it("deleteSubject refuses while referenced (SUB_IN_USE)", async () => {
    const error = await expectAppError(
      deleteSubject(adminCtx, { subjectId: SUBJECT_PHY }),
    );
    expect(error.code).toBe("SUB_IN_USE");
  });

  it("deletes an unreferenced subject (soft delete + audit)", async () => {
    await deleteSubject(adminCtx, { subjectId: SUBJECT_BIO });
    const row = await superPool.query(
      "SELECT deleted_at FROM subjects WHERE id = $1",
      [SUBJECT_BIO],
    );
    expect(
      (row.rows[0] as { deleted_at: Date | null }).deleted_at,
    ).not.toBeNull();
    const audit = await superPool.query(
      `SELECT entity_id FROM audit_logs
        WHERE institute_id = $1 AND action = 'subjects.subject.deleted'`,
      [INSTITUTE],
    );
    expect(audit.rows).toEqual([{ entity_id: SUBJECT_BIO }]);
  });

  it("deleteSection refuses while students are actively enrolled", async () => {
    const error = await expectAppError(
      deleteSection(adminCtx, { sectionId: SECTION_A }),
    );
    expect(error.code).toBe("CLS_HAS_ENROLLMENTS");
  });

  it("deleteSection cascades soft-deletes to the section's timetable slots", async () => {
    await deleteSection(adminCtx, { sectionId: SECTION_B });
    const section = await superPool.query(
      "SELECT deleted_at FROM sections WHERE id = $1",
      [SECTION_B],
    );
    expect(
      (section.rows[0] as { deleted_at: Date | null }).deleted_at,
    ).not.toBeNull();
    const liveSlots = await superPool.query(
      `SELECT count(*)::int AS n FROM class_schedules
        WHERE section_id = $1 AND deleted_at IS NULL`,
      [SECTION_B],
    );
    expect((liveSlots.rows[0] as { n: number }).n).toBe(0);
  });
});
