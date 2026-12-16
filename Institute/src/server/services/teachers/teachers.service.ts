import "server-only";

import type { Prisma } from "@prisma/client";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { todayInZone } from "@/lib/dates";
import { hasPermission, type Permission } from "@/lib/permissions";
import {
  activeRevision,
  createTeacherActionSchema,
  effectiveSalaryPaisa,
  deleteQualificationSchema,
  employmentStatusChangeSchema,
  localPhoneToE164,
  salaryRevisionSchema,
  type CreateTeacherInput,
  type DeleteQualificationInput,
  type EmploymentStatusChangeInput,
  type SalaryRevisionInput,
} from "@/features/teachers/schemas";
import { blindIndex, encryptPii, normalizeCnic } from "@/server/crypto/pii";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { forbiddenError } from "@/lib/errors";
import { writeAudit } from "@/server/services/audit/write-audit";
import { serverHlc } from "@/server/services/academic/hlc";
import { allocateBusinessNumber } from "@/server/services/students/numbers";
import { maskCnic } from "@/server/services/sync/handlers/master-tables/teachers";
import {
  allocateRowVersion,
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

/**
 * Teachers-module services (07 §4) — the ONLINE-ONLY intents of 03 §10.2:
 * onboarding (`createTeacher`, allocates `employee_no` per ADR-3), salary
 * revision (appends `teacher_salary_revisions` AND moves the teacher's
 * current salary in ONE transaction — 07 §4.3), employment-status
 * transitions (the minimal offboard of 07 §4.7: no dangling forward
 * references — live assignments end, schedule slots become explicit gaps),
 * and qualification deletes (deletes are never offline, 03 §10.2).
 *
 * Offline-capable intents (profile field edits, qualification add/edit,
 * performance notes) have NO service here — they are outbox `master.*`
 * mutations (see `features/teachers/mutations.offline.ts`).
 */

function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

async function instituteToday(tx: TenantTransaction, instituteId: string) {
  const settings = await tx.instituteSettings.findFirst({
    where: { instituteId },
    select: { timezone: true },
  });
  return todayInZone(settings?.timezone ?? "Asia/Karachi");
}

/* -------------------------------------------------------------------------- *
 * createTeacher (07 §4.2 onboard — SA per 03 §10.2)
 * -------------------------------------------------------------------------- */

export interface CreatedTeacher {
  teacherId: string;
  employeeNo: string;
}

export async function createTeacher(
  ctx: TenantContext,
  input: CreateTeacherInput,
): Promise<CreatedTeacher> {
  requirePermission(ctx, "teachers:create");
  const data = createTeacherActionSchema.parse(input);
  const cnicDigits = data.cnic === "" ? null : normalizeCnic(data.cnic);

  return withTenantTransaction(ctx, async (tx) => {
    if (cnicDigits !== null) {
      const duplicate = await tx.teacher.findFirst({
        where: { cnicHash: blindIndex(cnicDigits) },
        select: { id: true },
      });
      if (duplicate !== null) {
        throw new AppError(
          "TCH_DUPLICATE_CNIC",
          "A teacher with this CNIC already exists.",
          409,
        );
      }
    }

    const teacherId = newId();
    const employeeNo = await allocateBusinessNumber(tx, ctx.instituteId, "employee");
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      1 + data.qualifications.length,
    );

    await tx.teacher.create({
      data: {
        id: teacherId,
        instituteId: ctx.instituteId,
        employeeNo,
        fullName: data.fullName,
        gender: data.gender,
        joiningDate: new Date(`${data.joiningDate}T00:00:00.000Z`),
        phoneE164: localPhoneToE164(data.phone),
        address: data.address === "" ? null : data.address,
        experienceYears:
          data.experienceYears === "" ? null : Number(data.experienceYears),
        cnicEnc: cnicDigits === null ? null : encryptPii(cnicDigits),
        cnicHash: cnicDigits === null ? null : blindIndex(cnicDigits),
        monthlySalaryPaisa: BigInt(data.monthlySalaryPaisa),
        employmentStatus: "active",
        ...syncCreateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.TeacherUncheckedCreateInput,
    });

    for (const [index, qualification] of data.qualifications.entries()) {
      await tx.teacherQualification.create({
        data: {
          id: newId(),
          instituteId: ctx.instituteId,
          teacherId,
          degree: qualification.degree,
          institution:
            qualification.institution === "" ? null : qualification.institution,
          yearCompleted:
            qualification.yearCompleted === ""
              ? null
              : Number(qualification.yearCompleted),
          grade: qualification.grade === "" ? null : qualification.grade,
          ...syncCreateStamp({
            rowVersion: rowVersions[index + 1]!,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        } as Prisma.TeacherQualificationUncheckedCreateInput,
      });
    }

    await writeAudit(tx, ctx, {
      action: "teachers.teacher.created",
      entityType: "teacher",
      entityId: teacherId,
      // PII masked per 04 §5 — the ciphertext lives in the row, never here.
      after: {
        employee_no: employeeNo,
        full_name: data.fullName,
        gender: data.gender,
        joining_date: data.joiningDate,
        cnic: maskCnic(cnicDigits),
        monthly_salary_paisa: data.monthlySalaryPaisa,
        qualifications: data.qualifications.length,
      },
      source: "online",
    });

    return { teacherId, employeeNo };
  });
}

/* -------------------------------------------------------------------------- *
 * reviseSalary (07 §4.3: history row + current salary, ONE transaction)
 * -------------------------------------------------------------------------- */

export interface RevisedSalary {
  revisionId: string;
  /** The teacher's current salary AFTER the revision applied. */
  currentSalaryPaisa: string;
  /** False when the revision is future-dated (scheduled raise). */
  effectiveNow: boolean;
}

export async function reviseSalary(
  ctx: TenantContext,
  teacherId: string,
  input: SalaryRevisionInput,
): Promise<RevisedSalary> {
  requirePermission(ctx, "teachers:update");
  const data = salaryRevisionSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const teacher = await tx.teacher.findFirst({
      where: { id: teacherId },
      select: { id: true, monthlySalaryPaisa: true },
    });
    if (teacher === null) {
      throw notFoundError("TCH_NOT_FOUND", "This teacher does not exist.");
    }

    const existing = await tx.teacherSalaryRevision.findFirst({
      where: {
        teacherId,
        effectiveFrom: new Date(`${data.effectiveFrom}T00:00:00.000Z`),
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new AppError(
        "TCH_SALARY_REVISION_EXISTS",
        "A salary revision with this effective date already exists.",
        409,
      );
    }

    const revisionId = newId();
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 2);
    await tx.teacherSalaryRevision.create({
      data: {
        id: revisionId,
        instituteId: ctx.instituteId,
        teacherId,
        effectiveFrom: new Date(`${data.effectiveFrom}T00:00:00.000Z`),
        monthlySalaryPaisa: BigInt(data.monthlySalaryPaisa),
        reason: data.reason === "" ? null : data.reason,
        approvedBy: ctx.userId,
        ...syncCreateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.TeacherSalaryRevisionUncheckedCreateInput,
    });

    // Recompute the CURRENT salary from the full history (effective-date
    // logic in features/teachers/salary.ts): a backdated revision must not
    // override a later one, and a future-dated revision changes nothing yet.
    const today = await instituteToday(tx, ctx.instituteId);
    const history = await tx.teacherSalaryRevision.findMany({
      where: { teacherId },
      select: { effectiveFrom: true, monthlySalaryPaisa: true },
    });
    const revisions = history.map((row) => ({
      effective_from: row.effectiveFrom.toISOString().slice(0, 10),
      monthly_salary_paisa: row.monthlySalaryPaisa,
    }));
    const current = effectiveSalaryPaisa(
      revisions,
      teacher.monthlySalaryPaisa,
      today,
    );
    const effectiveNow =
      activeRevision(revisions, today)?.effective_from === data.effectiveFrom;

    if (current !== teacher.monthlySalaryPaisa) {
      await tx.teacher.update({
        where: { id: teacherId },
        data: {
          monthlySalaryPaisa: current,
          ...syncUpdateStamp({
            rowVersion: rowVersions[1]!,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }

    await writeAudit(tx, ctx, {
      action: "teachers.salary.revised",
      entityType: "teacher",
      entityId: teacherId,
      before: { monthly_salary_paisa: teacher.monthlySalaryPaisa.toString() },
      after: {
        revision_id: revisionId,
        effective_from: data.effectiveFrom,
        monthly_salary_paisa: data.monthlySalaryPaisa,
        reason: data.reason === "" ? null : data.reason,
        current_after: current.toString(),
      },
      source: "online",
    });

    return {
      revisionId,
      currentSalaryPaisa: current.toString(),
      effectiveNow,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * setEmploymentStatus (07 §4.2 offboard / §4.7 no dangling forward refs)
 * -------------------------------------------------------------------------- */

export interface EmploymentStatusResult {
  teacherId: string;
  status: EmploymentStatusChangeInput["status"];
  endedAssignments: number;
  vacatedScheduleSlots: number;
}

export async function setEmploymentStatus(
  ctx: TenantContext,
  input: EmploymentStatusChangeInput,
): Promise<EmploymentStatusResult> {
  requirePermission(ctx, "teachers:update");
  const data = employmentStatusChangeSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const teacher = await tx.teacher.findFirst({
      where: { id: data.teacherId },
      select: { id: true, employmentStatus: true, fullName: true },
    });
    if (teacher === null) {
      throw notFoundError("TCH_NOT_FOUND", "This teacher does not exist.");
    }
    if (teacher.employmentStatus === data.status) {
      return {
        teacherId: data.teacherId,
        status: data.status,
        endedAssignments: 0,
        vacatedScheduleSlots: 0,
      };
    }

    const leaving = data.status === "resigned" || data.status === "terminated";
    let endedAssignments = 0;
    let vacatedScheduleSlots = 0;

    if (leaving) {
      // 07 §4.7 invariant, enforced in the SAME transaction: no active
      // teacher_assignments and no class_schedules rows may point at a
      // non-active teacher. Assignments soft-delete (history keeps meaning);
      // schedule slots become explicit `teacher_id NULL` gaps the dashboard
      // flags. Historical attendance/marks keep the original teacher_id —
      // facts don't get rewritten.
      const assignments = await tx.teacherAssignment.findMany({
        where: { teacherId: data.teacherId },
        select: { id: true },
      });
      const schedules = await tx.classSchedule.findMany({
        where: { teacherId: data.teacherId },
        select: { id: true },
      });
      const rowVersions = await allocateRowVersions(
        tx,
        ctx.instituteId,
        assignments.length + schedules.length + 1,
      );
      let cursor = 0;
      for (const assignment of assignments) {
        await tx.teacherAssignment.update({
          where: { id: assignment.id },
          data: {
            deletedAt: new Date(),
            ...syncUpdateStamp({
              rowVersion: rowVersions[cursor]!,
              hlc: serverHlc(),
              actor: ctx.userId,
            }),
          },
        });
        cursor += 1;
      }
      for (const schedule of schedules) {
        await tx.classSchedule.update({
          where: { id: schedule.id },
          data: {
            teacherId: null,
            ...syncUpdateStamp({
              rowVersion: rowVersions[cursor]!,
              hlc: serverHlc(),
              actor: ctx.userId,
            }),
          },
        });
        cursor += 1;
      }
      endedAssignments = assignments.length;
      vacatedScheduleSlots = schedules.length;

      await tx.teacher.update({
        where: { id: data.teacherId },
        data: {
          employmentStatus: data.status,
          ...syncUpdateStamp({
            rowVersion: rowVersions[cursor]!,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    } else {
      const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
      await tx.teacher.update({
        where: { id: data.teacherId },
        data: {
          employmentStatus: data.status,
          ...syncUpdateStamp({
            rowVersion,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        },
      });
    }

    await writeAudit(tx, ctx, {
      action: leaving
        ? "teachers.teacher.deactivated"
        : "teachers.teacher.status_changed",
      entityType: "teacher",
      entityId: data.teacherId,
      before: { employment_status: teacher.employmentStatus },
      after: {
        employment_status: data.status,
        effective_from: data.effectiveFrom,
        ended_assignments: endedAssignments,
        vacated_schedule_slots: vacatedScheduleSlots,
      },
      source: "online",
    });

    return {
      teacherId: data.teacherId,
      status: data.status,
      endedAssignments,
      vacatedScheduleSlots,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * deleteQualification (deletes are online-only Server Actions — 03 §10.2)
 * -------------------------------------------------------------------------- */

export async function deleteQualification(
  ctx: TenantContext,
  input: DeleteQualificationInput,
): Promise<{ qualificationId: string }> {
  requirePermission(ctx, "teachers:update");
  const data = deleteQualificationSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const qualification = await tx.teacherQualification.findFirst({
      where: { id: data.qualificationId, teacherId: data.teacherId },
      select: { id: true, degree: true },
    });
    if (qualification === null) {
      throw notFoundError(
        "TCH_QUALIFICATION_NOT_FOUND",
        "This qualification does not exist.",
      );
    }
    const rowVersion = await allocateRowVersion(tx, ctx.instituteId);
    await tx.teacherQualification.update({
      where: { id: data.qualificationId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({ rowVersion, hlc: serverHlc(), actor: ctx.userId }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "teachers.qualification.deleted",
      entityType: "qualification",
      entityId: data.qualificationId,
      before: { degree: qualification.degree },
      source: "online",
    });
    return { qualificationId: data.qualificationId };
  });
}
