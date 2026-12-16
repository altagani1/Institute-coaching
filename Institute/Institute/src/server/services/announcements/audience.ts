import "server-only";

import type { TenantTransaction } from "@/server/db/rls";
import {
  resolveGuardianSmsTargets,
  resolveRoleUsers,
  type GuardianSmsTarget,
} from "@/server/services/notifications/recipients";

/**
 * Announcement audience resolution (08 §3.2, the BINDING algorithm) — the
 * ONE resolver behind both consumers:
 *
 * - the `announcements.announcement.published` event handler
 *   (`notifications/handlers/announcements.ts`) resolves the frozen SMS
 *   fan-out + staff in-app set at publish time, and
 * - the `previewAudience` Server Action shows the composer the live
 *   "will reach 143 parents (SMS), 12 teachers (in-app)" count.
 *
 * Targets are OR-unioned. Student-flavored targets (`all_students`, `class`,
 * `section`, `batch`, `parents`) resolve to each active enrolled student's
 * PRIMARY guardian phone (SMS-first market — the parent is the reachable
 * endpoint); `teachers` resolves to active teacher users (in-app + push;
 * guardians are the only SMS `recipient_kind` the engine dials — 09 §2.2).
 * Guardian recipients are DEDUPLICATED BY PHONE (blind index): two siblings
 * in one class produce one SMS to the shared guardian number.
 */

export type AudienceTargetType =
  | "all_students"
  | "class"
  | "section"
  | "batch"
  | "teachers"
  | "parents";

/** One symbolic target row (matches `announcement_targets` scope columns). */
export interface AudienceTarget {
  targetType: AudienceTargetType;
  classId?: string | null;
  sectionId?: string | null;
  batchId?: string | null;
}

const STUDENT_FLAVORED: ReadonlySet<AudienceTargetType> = new Set([
  "all_students",
  "class",
  "section",
  "batch",
  "parents",
]);

/**
 * The CURRENT student set matched by the OR-union of student-flavored
 * targets: active students, and for scoped targets, active (non-deleted)
 * enrollments in the scope. Resolved at call time, never materialized
 * (02 §8: targets are symbolic).
 */
export async function resolveAudienceStudentIds(
  tx: TenantTransaction,
  targets: readonly AudienceTarget[],
): Promise<string[]> {
  const studentTargets = targets.filter((t) => STUDENT_FLAVORED.has(t.targetType));
  if (studentTargets.length === 0) return [];

  const wholeInstitute = studentTargets.some(
    (t) => t.targetType === "all_students" || t.targetType === "parents",
  );
  if (wholeInstitute) {
    const students = await tx.student.findMany({
      where: { status: "active", deletedAt: null },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    return students.map((s) => s.id);
  }

  const scopes: Record<string, unknown>[] = [];
  for (const target of studentTargets) {
    if (target.targetType === "class" && target.classId != null) {
      scopes.push({ classId: target.classId });
    } else if (
      target.targetType === "section" &&
      target.classId != null &&
      target.sectionId != null
    ) {
      scopes.push({ classId: target.classId, sectionId: target.sectionId });
    } else if (target.targetType === "batch" && target.batchId != null) {
      scopes.push({ batchId: target.batchId });
    }
  }
  if (scopes.length === 0) return [];

  const enrollments = await tx.enrollment.findMany({
    where: {
      OR: scopes,
      status: "active",
      deletedAt: null,
      student: { status: "active", deletedAt: null },
    },
    select: { studentId: true },
    orderBy: { studentId: "asc" },
  });
  return [...new Set(enrollments.map((e) => e.studentId))];
}

export interface ResolvedAudience {
  /** Unique physical phones (deduped by blind index) — one SMS each. */
  guardians: GuardianSmsTarget[];
  /** Students matched by the student-flavored targets (pre-phone-dedupe). */
  studentCount: number;
  /** Active teacher users — the in-app/push audience. */
  teacherUserIds: string[];
}

/** Resolve the full audience once (shared by handler, preview and gates). */
export async function resolveAudience(
  tx: TenantTransaction,
  targets: readonly AudienceTarget[],
): Promise<ResolvedAudience> {
  const studentIds = await resolveAudienceStudentIds(tx, targets);
  const byStudent = await resolveGuardianSmsTargets(tx, studentIds);

  // Dedupe by phone blind index: siblings sharing a guardian phone collapse
  // to one target (08 §3.2). Map iteration preserves studentIds order.
  const byPhone = new Map<string, GuardianSmsTarget>();
  for (const target of byStudent.values()) {
    if (!byPhone.has(target.phoneHash)) byPhone.set(target.phoneHash, target);
  }

  const wantsTeachers = targets.some((t) => t.targetType === "teachers");
  const teachers = wantsTeachers ? await resolveRoleUsers(tx, ["teacher"]) : [];

  return {
    guardians: [...byPhone.values()],
    studentCount: studentIds.length,
    teacherUserIds: teachers
      .map((t) => t.userId)
      .filter((id): id is string => id !== undefined),
  };
}
