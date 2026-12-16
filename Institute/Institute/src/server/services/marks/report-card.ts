import { z } from "zod";

import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { hasPermission } from "@/lib/permissions";
import { loadTeacherScope, teacherOwns } from "@/server/dal/teacher-scope";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  listStudentReportCardsSchema,
  type ListStudentReportCardsInput,
  type StudentReportCardSummary,
} from "@/features/marks/schemas";

/**
 * Report-card reads (08 §6.5 — Category O, online-only): the PDF export's
 * data loader and the student profile Results tab's history list. Reads are
 * DAL-authorized here (`marks:read` + teacher `(own)` scope via
 * `teacher_assignments`) because the export Route Handler is a publicly
 * reachable URL (03 §7.1).
 */

/* -------------------------------------------------------------------------- *
 * Snapshot schema (defensive parse of the frozen jsonb before rendering)
 * -------------------------------------------------------------------------- */

const SnapshotSubjectSchema = z.object({
  testId: z.string(),
  subjectId: z.string(),
  subjectName: z.string(),
  testDate: z.string(),
  totalMarks: z.number(),
  passingMarks: z.number().nullable(),
  obtainedMarks: z.number().nullable(),
  isAbsent: z.boolean(),
  percentBp: z.number().nullable(),
  grade: z.string().nullable(),
  sectionRank: z.number().nullable(),
  sectionCohort: z.number(),
});

const SnapshotSchema = z.object({
  session: z.object({
    id: z.string(),
    name: z.string(),
    type: z.string(),
    startDate: z.string(),
    endDate: z.string(),
  }),
  subjects: z.array(SnapshotSubjectSchema),
  totals: z.object({
    obtained: z.number(),
    maximum: z.number(),
    percentBp: z.number(),
    grade: z.string(),
  }),
  ranks: z.object({
    section: z.object({ rank: z.number().nullable(), cohort: z.number() }),
    class: z.object({ rank: z.number().nullable(), cohort: z.number() }),
  }),
  publishedAt: z.string(),
});
export type ReportCardSnapshot = z.infer<typeof SnapshotSchema>;

export interface ReportCardData {
  reportCardId: string;
  instituteName: string;
  timeZone: string;
  studentName: string;
  admissionNo: string | null;
  rollNo: string | null;
  className: string;
  sectionName: string;
  remarks: string | null;
  snapshot: ReportCardSnapshot;
  /** Derived 08 §6.6 flag: an entry changed after this publish. */
  underCorrection: boolean;
}

/* -------------------------------------------------------------------------- *
 * Scope guard
 * -------------------------------------------------------------------------- */

async function assertReadScope(
  tx: TenantTransaction,
  ctx: TenantContext,
  enrollment: { classId: string; sectionId: string; batchId: string },
): Promise<void> {
  if (ctx.role !== "teacher") return; // admin/receptionist pass on marks:read
  const scope = await loadTeacherScope(tx, ctx.userId);
  if (!teacherOwns(scope, enrollment)) {
    throw forbiddenError("This student is outside your assigned groups.");
  }
}

/** Any entry newer than the publish instant ⇒ "under correction" (derived). */
async function isUnderCorrection(
  tx: TenantTransaction,
  testSessionId: string,
  publishedAt: Date | null,
  studentId?: string,
): Promise<boolean> {
  if (publishedAt === null) return false;
  const newer = await tx.markEntry.count({
    where: {
      testSessionId,
      updatedAt: { gt: publishedAt },
      ...(studentId === undefined ? {} : { studentId }),
    },
  });
  return newer > 0;
}

/* -------------------------------------------------------------------------- *
 * PDF loader (GET /api/v1/exports/report-cards/{reportCardId})
 * -------------------------------------------------------------------------- */

export async function loadReportCardData(
  ctx: TenantContext,
  reportCardId: string,
): Promise<ReportCardData> {
  if (!hasPermission(ctx.role, "marks:read")) {
    throw forbiddenError();
  }
  return withTenantTransaction(ctx, async (tx) => {
    const card = await tx.reportCard.findFirst({
      where: { id: reportCardId },
      select: {
        id: true,
        testSessionId: true,
        studentId: true,
        remarks: true,
        snapshot: true,
        publishedAt: true,
        student: {
          select: { fullName: true, admissionNo: true },
        },
        enrollment: {
          select: {
            classId: true,
            sectionId: true,
            batchId: true,
            rollNo: true,
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
    });
    if (card === null) {
      throw notFoundError("MRK_NOT_FOUND", "This report card does not exist.");
    }
    if (card.publishedAt === null) {
      throw new AppError(
        "MRK_RESULTS_NOT_PUBLISHED",
        "This report card has not been published yet.",
        409,
      );
    }
    await assertReadScope(tx, ctx, card.enrollment);

    const snapshot = SnapshotSchema.safeParse(card.snapshot);
    if (!snapshot.success) {
      throw new AppError(
        "MRK_SNAPSHOT_INVALID",
        "The frozen result snapshot is unreadable — republish the session.",
        500,
        { cause: snapshot.error },
      );
    }

    const institute = await tx.institute.findFirst({
      where: { id: ctx.instituteId },
      select: { name: true, settings: { select: { timezone: true } } },
    });

    return {
      reportCardId: card.id,
      instituteName: institute?.name ?? "Institute",
      timeZone: institute?.settings?.timezone ?? "Asia/Karachi",
      studentName: card.student.fullName,
      admissionNo: card.student.admissionNo,
      rollNo: card.enrollment.rollNo,
      className: card.enrollment.class.name,
      sectionName: card.enrollment.section.name,
      remarks: card.remarks,
      snapshot: snapshot.data,
      underCorrection: await isUnderCorrection(
        tx,
        card.testSessionId,
        card.publishedAt,
      ),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Result history (student profile Results tab, 08 §6.5)
 * -------------------------------------------------------------------------- */

export async function listStudentReportCards(
  ctx: TenantContext,
  rawInput: ListStudentReportCardsInput,
): Promise<StudentReportCardSummary[]> {
  if (!hasPermission(ctx.role, "marks:read")) {
    throw forbiddenError();
  }
  const input = listStudentReportCardsSchema.parse(rawInput);

  return withTenantTransaction(ctx, async (tx) => {
    const cards = await tx.reportCard.findMany({
      where: { studentId: input.studentId, publishedAt: { not: null } },
      select: {
        id: true,
        testSessionId: true,
        totalObtained: true,
        totalMaximum: true,
        percentBp: true,
        grade: true,
        rankInSection: true,
        snapshot: true,
        publishedAt: true,
        enrollment: {
          select: { classId: true, sectionId: true, batchId: true },
        },
        testSession: {
          select: {
            name: true,
            sessionType: true,
            startDate: true,
            endDate: true,
          },
        },
      },
      orderBy: { publishedAt: "desc" },
    });

    if (ctx.role === "teacher") {
      const scope = await loadTeacherScope(tx, ctx.userId);
      const anyOwned = cards.some((card) => teacherOwns(scope, card.enrollment));
      // Uniform failure: outside scope reads as "no results", never a probe.
      if (!anyOwned && cards.length > 0) return [];
    }

    const summaries: StudentReportCardSummary[] = [];
    for (const card of cards) {
      const snapshot = SnapshotSchema.safeParse(card.snapshot);
      const sectionCohort = snapshot.success
        ? snapshot.data.ranks.section.cohort
        : null;
      summaries.push({
        reportCardId: card.id,
        testSessionId: card.testSessionId,
        sessionName: card.testSession.name,
        sessionType: card.testSession.sessionType,
        startDate: card.testSession.startDate.toISOString().slice(0, 10),
        endDate: card.testSession.endDate.toISOString().slice(0, 10),
        totalObtained: card.totalObtained,
        totalMaximum: card.totalMaximum,
        percentBp: card.percentBp,
        grade: card.grade,
        rankInSection: card.rankInSection,
        sectionCohort,
        publishedAt: (card.publishedAt as Date).toISOString(),
        underCorrection: await isUnderCorrection(
          tx,
          card.testSessionId,
          card.publishedAt,
        ),
      });
    }
    return summaries;
  });
}
