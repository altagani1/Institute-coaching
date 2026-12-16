import { forbiddenError } from "@/lib/errors";
import type { Role } from "@/lib/permissions";
import type { TenantTransaction } from "@/server/db/rls";
import { loadTeacherScope, type TeacherScope } from "@/server/dal/teacher-scope";

/**
 * Role pull buckets (sync-decision §5, NORMATIVE table) implemented as data:
 * every synced table (02's F/M/S/R catalog, 37 tables) maps each sync role
 * to a scope strategy. Scopes are computed SERVER-SIDE from the verified
 * token — never from client input.
 *
 * | Role | Buckets (spec) |
 * |---|---|
 * | all roles | institute settings, classes/sections/batches (+ their
 * |           | `academic_sessions` container), subjects, fee structures,
 * |           | announcements |
 * | receptionist | all students/guardians/enrollments + invoices/payments/
 * |              | expense vouchers; STUDENT attendance; NO marks, NO salaries,
 * |              | NO teacher tables |
 * | teacher | students/attendance/tests/marks of assigned (class, section,
 * |         | batch) groups; own profile + payslips + assignments/schedule;
 * |         | NO fee/expense transaction tables |
 * | admin | everything in the institute |
 *
 * Documented judgment calls where the spec table is silent (kept as data so
 * later stages refine a single line):
 * - `class_schedules`: reference timetable — institute-wide for admin/
 *   receptionist, own rows for teachers.
 * - `grading_schemes`(+bands): needed for offline marks entry → admin +
 *   teacher; receptionist has no marks bucket.
 * - announcements: "targeted at them" — the announcements module (Stage F)
 *   tightened Stage C's institute-wide rows to PUBLISHED/EXPIRED only, for
 *   every role: draft/scheduled/cancelled rows are server-only workflow
 *   state, which also makes draft target replacement safe on the
 *   tombstone-less `announcement_targets` table (the publish path re-stamps
 *   targets so they enter the cursor stream once the predicate admits
 *   them). Per-role symbolic-target narrowing can tighten this further with
 *   the portal stage.
 * - `finance_periods`: receptionist/admin per 02 §6.11 (offline closed-period
 *   guard).
 */

/** Sync is a tenant surface: super_admin tokens are rejected upstream. */
export type SyncRole = Exclude<Role, "super_admin">;

export interface ScopeContext {
  instituteId: string;
  userId: string;
  /** Resolved once per pull for teacher tokens; `null` otherwise. */
  teacher: TeacherScope | null;
}

/** Prisma where-fragment builder (merged into the tenant-scoped query). */
export type ScopeWhere = (ctx: ScopeContext) => Record<string, unknown>;

export type BucketScope =
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "where"; where: ScopeWhere };

export interface SyncTableConfig {
  /** Wire/Postgres table name (= Prisma `@@map`). */
  table: string;
  /** Prisma model name (serializer key). */
  model: string;
  /** Prisma delegate property on the tenant client. */
  delegate: string;
  /** Table carries `deleted_at` (SOFT pack) — pull must include tombstones. */
  softDelete: boolean;
  scopes: Record<SyncRole, BucketScope>;
}

const ALL: BucketScope = { kind: "all" };
const NONE: BucketScope = { kind: "none" };
const where = (fn: ScopeWhere): BucketScope => ({ kind: "where", where: fn });

/** Match-nothing fragment (teacher with no live teacher row/assignments). */
const NOTHING: Record<string, unknown> = { id: { in: [] } };

/** Distinct assigned (class, section, batch) triples. */
function teacherGroups(ctx: ScopeContext): Record<string, unknown>[] {
  const groups = ctx.teacher?.groups ?? [];
  const seen = new Set<string>();
  const triples: Record<string, unknown>[] = [];
  for (const g of groups) {
    const key = `${g.classId}/${g.sectionId}/${g.batchId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    triples.push({ classId: g.classId, sectionId: g.sectionId, batchId: g.batchId });
  }
  return triples;
}

function groupsOr(ctx: ScopeContext): Record<string, unknown> {
  const triples = teacherGroups(ctx);
  return triples.length === 0 ? NOTHING : { OR: triples };
}

/** Group triples tolerating a NULL section (whole-class tests). */
function groupsOrNullSection(ctx: ScopeContext): Record<string, unknown> {
  const triples = teacherGroups(ctx);
  if (triples.length === 0) return NOTHING;
  return {
    OR: triples.map((t) => ({
      classId: t["classId"],
      batchId: t["batchId"],
      OR: [{ sectionId: t["sectionId"] }, { sectionId: null }],
    })),
  };
}

function ownTeacherRow(ctx: ScopeContext): Record<string, unknown> {
  return ctx.teacher?.teacherId != null ? { id: ctx.teacher.teacherId } : NOTHING;
}

function ownTeacherId(ctx: ScopeContext): Record<string, unknown> {
  return ctx.teacher?.teacherId != null
    ? { teacherId: ctx.teacher.teacherId }
    : NOTHING;
}

/** Students of the teacher's assigned groups (via live enrollments). */
function groupStudents(ctx: ScopeContext): Record<string, unknown> {
  const triples = teacherGroups(ctx);
  return triples.length === 0
    ? NOTHING
    : { enrollments: { some: { OR: triples, deletedAt: null } } };
}

function ofGroupStudents(ctx: ScopeContext): Record<string, unknown> {
  const students = groupStudents(ctx);
  return students === NOTHING ? NOTHING : { student: students };
}

/** Reader-visible announcement lifecycle states (08 §3.3; service.ts
 * `MIRRORED_ANNOUNCEMENT_STATUSES` — keep in sync). */
const MIRRORED_ANNOUNCEMENT_STATUSES = ["published", "expired"] as const;

function publishedAnnouncements(): Record<string, unknown> {
  return { status: { in: [...MIRRORED_ANNOUNCEMENT_STATUSES] } };
}

function ofPublishedAnnouncements(): Record<string, unknown> {
  return {
    announcement: { status: { in: [...MIRRORED_ANNOUNCEMENT_STATUSES] } },
  };
}

export const SYNC_TABLES: readonly SyncTableConfig[] = [
  // ---- all-roles reference -------------------------------------------------
  { table: "institute_settings", model: "InstituteSettings", delegate: "instituteSettings", softDelete: false, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "academic_sessions", model: "AcademicSession", delegate: "academicSession", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "classes", model: "Class", delegate: "class", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "sections", model: "Section", delegate: "section", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "batches", model: "Batch", delegate: "batch", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "subjects", model: "Subject", delegate: "subject", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "announcements", model: "Announcement", delegate: "announcement", softDelete: true, scopes: { admin: where(publishedAnnouncements), teacher: where(publishedAnnouncements), receptionist: where(publishedAnnouncements) } },
  { table: "announcement_targets", model: "AnnouncementTarget", delegate: "announcementTarget", softDelete: false, scopes: { admin: where(ofPublishedAnnouncements), teacher: where(ofPublishedAnnouncements), receptionist: where(ofPublishedAnnouncements) } },
  { table: "fee_structures", model: "FeeStructure", delegate: "feeStructure", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "fee_structure_items", model: "FeeStructureItem", delegate: "feeStructureItem", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "late_fee_rules", model: "LateFeeRule", delegate: "lateFeeRule", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: ALL } },
  { table: "class_schedules", model: "ClassSchedule", delegate: "classSchedule", softDelete: true, scopes: { admin: ALL, teacher: where(ownTeacherId), receptionist: ALL } },

  // ---- teacher-domain ------------------------------------------------------
  { table: "teachers", model: "Teacher", delegate: "teacher", softDelete: true, scopes: { admin: ALL, teacher: where(ownTeacherRow), receptionist: NONE } },
  { table: "teacher_assignments", model: "TeacherAssignment", delegate: "teacherAssignment", softDelete: true, scopes: { admin: ALL, teacher: where(ownTeacherId), receptionist: NONE } },
  { table: "salary_payslips", model: "SalaryPayslip", delegate: "salaryPayslip", softDelete: false, scopes: { admin: ALL, teacher: where(ownTeacherId), receptionist: NONE } },
  // Ratified into the sync whitelist by the teachers module (07 §4 data
  // table + 07 line-5 open question). Qualifications gained the anticipated
  // teacher self-scope with the portal stage (07 §7 profile screen; new
  // rows flow through pull, existing rows arrive on bootstrap/reset).
  // Performance notes and salary revisions stay admin-only — the portal
  // reads payslips, never revision history.
  { table: "teacher_qualifications", model: "TeacherQualification", delegate: "teacherQualification", softDelete: true, scopes: { admin: ALL, teacher: where(ownTeacherId), receptionist: NONE } },
  { table: "teacher_performance_notes", model: "TeacherPerformanceNote", delegate: "teacherPerformanceNote", softDelete: true, scopes: { admin: ALL, teacher: NONE, receptionist: NONE } },
  { table: "teacher_salary_revisions", model: "TeacherSalaryRevision", delegate: "teacherSalaryRevision", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: NONE } },

  // ---- students-domain -----------------------------------------------------
  { table: "students", model: "Student", delegate: "student", softDelete: true, scopes: { admin: ALL, teacher: where(groupStudents), receptionist: ALL } },
  { table: "guardians", model: "Guardian", delegate: "guardian", softDelete: true, scopes: { admin: ALL, teacher: where(ofGroupStudents), receptionist: ALL } },
  { table: "student_phones", model: "StudentPhone", delegate: "studentPhone", softDelete: true, scopes: { admin: ALL, teacher: where(ofGroupStudents), receptionist: ALL } },
  { table: "enrollments", model: "Enrollment", delegate: "enrollment", softDelete: true, scopes: { admin: ALL, teacher: where(groupsOr), receptionist: ALL } },
  { table: "student_subjects", model: "StudentSubject", delegate: "studentSubject", softDelete: true, scopes: { admin: ALL, teacher: where((ctx) => { const or = groupsOr(ctx); return or === NOTHING ? NOTHING : { enrollment: or }; }), receptionist: ALL } },

  // ---- attendance (category S) ---------------------------------------------
  {
    table: "attendance_sheets", model: "AttendanceSheet", delegate: "attendanceSheet", softDelete: false,
    scopes: {
      admin: ALL,
      teacher: where((ctx) => {
        const triples = teacherGroups(ctx);
        const teacherDay = { sheetType: "teacher" };
        return triples.length === 0
          ? teacherDay
          : { OR: [...triples, teacherDay] };
      }),
      receptionist: where(() => ({ sheetType: "student" })),
    },
  },
  {
    table: "attendance_entries", model: "AttendanceEntry", delegate: "attendanceEntry", softDelete: false,
    scopes: {
      admin: ALL,
      teacher: where((ctx) => {
        const triples = teacherGroups(ctx);
        const own = ctx.teacher?.teacherId != null ? [{ teacherId: ctx.teacher.teacherId }] : [];
        const groups = triples.length > 0 ? [{ sheet: { sheetType: "student", OR: triples } }] : [];
        const or = [...groups, ...own];
        return or.length === 0 ? NOTHING : { OR: or };
      }),
      receptionist: where(() => ({ sheet: { sheetType: "student" } })),
    },
  },

  // ---- assessment ----------------------------------------------------------
  { table: "grading_schemes", model: "GradingScheme", delegate: "gradingScheme", softDelete: true, scopes: { admin: ALL, teacher: ALL, receptionist: NONE } },
  { table: "grading_scheme_bands", model: "GradingSchemeBand", delegate: "gradingSchemeBand", softDelete: false, scopes: { admin: ALL, teacher: ALL, receptionist: NONE } },
  { table: "test_sessions", model: "TestSession", delegate: "testSession", softDelete: true, scopes: { admin: ALL, teacher: where((ctx) => { const or = groupsOrNullSection(ctx); return or === NOTHING ? NOTHING : { tests: { some: or } }; }), receptionist: NONE } },
  { table: "tests", model: "Test", delegate: "test", softDelete: true, scopes: { admin: ALL, teacher: where(groupsOrNullSection), receptionist: NONE } },
  { table: "mark_entries", model: "MarkEntry", delegate: "markEntry", softDelete: false, scopes: { admin: ALL, teacher: where((ctx) => { const or = groupsOrNullSection(ctx); return or === NOTHING ? NOTHING : { test: or }; }), receptionist: NONE } },

  // ---- finance (teacher: NO fee/expense transaction tables) -----------------
  { table: "student_fee_assignments", model: "StudentFeeAssignment", delegate: "studentFeeAssignment", softDelete: true, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "student_discounts", model: "StudentDiscount", delegate: "studentDiscount", softDelete: true, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "fee_invoices", model: "FeeInvoice", delegate: "feeInvoice", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "fee_invoice_items", model: "FeeInvoiceItem", delegate: "feeInvoiceItem", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "fee_payments", model: "FeePayment", delegate: "feePayment", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "payment_allocations", model: "PaymentAllocation", delegate: "paymentAllocation", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "payment_voids", model: "PaymentVoid", delegate: "paymentVoid", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "finance_periods", model: "FinancePeriod", delegate: "financePeriod", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "expense_categories", model: "ExpenseCategory", delegate: "expenseCategory", softDelete: true, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
  { table: "expense_vouchers", model: "ExpenseVoucher", delegate: "expenseVoucher", softDelete: false, scopes: { admin: ALL, teacher: NONE, receptionist: ALL } },
];

const TABLE_INDEX = new Map(SYNC_TABLES.map((config) => [config.table, config]));

export function syncTableConfig(table: string): SyncTableConfig | undefined {
  return TABLE_INDEX.get(table);
}

/** Narrow a token role to a sync role; super_admin has no buckets. */
export function asSyncRole(role: Role): SyncRole {
  if (role === "super_admin") {
    throw forbiddenError("Sync is only available to institute accounts.");
  }
  return role;
}

/** Tables in a role's bucket (pull targets; also the `resetBuckets` list). */
export function bucketTablesForRole(role: SyncRole): string[] {
  return SYNC_TABLES.filter((c) => c.scopes[role].kind !== "none").map(
    (c) => c.table,
  );
}

/** Resolve the scope context (teacher assignments) once per request. */
export async function resolveScopeContext(
  tx: TenantTransaction,
  role: SyncRole,
  instituteId: string,
  userId: string,
): Promise<ScopeContext> {
  return {
    instituteId,
    userId,
    teacher: role === "teacher" ? await loadTeacherScope(tx, userId) : null,
  };
}

/** The concrete where-fragment for one table under one role, or `null` = excluded. */
export function scopeWhereFor(
  config: SyncTableConfig,
  role: SyncRole,
  ctx: ScopeContext,
): Record<string, unknown> | null {
  const scope = config.scopes[role];
  switch (scope.kind) {
    case "all":
      return {};
    case "none":
      return null;
    case "where":
      return scope.where(ctx);
  }
}
