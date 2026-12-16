import "server-only";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  assertSubjectInScope,
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

import {
  CreatePaperInputSchema,
  PaperIdInputSchema,
  SetPaperQuestionsInputSchema,
  type CreatePaperInput,
  type PaperIdInput,
  type SetPaperQuestionsInput,
} from "@/features/question-bank/schemas";

/**
 * Paper lifecycle (08 §4.2–§4.3). Category O — online-only.
 *
 *   draft ──finalize──▶ finalized ──archive──▶ archived
 *     └── delete (soft; drafts only)
 *
 * Papers snapshot nothing: the rendered PDF is the frozen artifact (02 §9.2)
 * — the export route renders from live rows, and corrections after finalize
 * mean "archive + new paper", never edits. Finalize is where
 * `usage_count`/`last_used_at` advance (recency exclusion for the random
 * generator and AI candidate pre-selection).
 */

interface PaperRow {
  id: string;
  subjectId: string;
  status: "draft" | "finalized" | "archived";
  title: string;
  totalMarks: number;
}

async function loadPaperForWrite(
  tx: TenantTransaction,
  ctx: TenantContext,
  paperId: string,
): Promise<PaperRow> {
  const paper = await tx.paper.findFirst({
    where: { id: paperId, deletedAt: null },
    select: {
      id: true,
      subjectId: true,
      status: true,
      title: true,
      totalMarks: true,
    },
  });
  if (paper === null) {
    throw notFoundError("QBK_PAPER_NOT_FOUND", "Paper not found.");
  }
  const scope = await resolveSubjectScope(tx, ctx);
  assertSubjectInScope(scope, paper.subjectId);
  return paper;
}

export async function createPaper(
  ctx: TenantContext,
  input: CreatePaperInput,
): Promise<{ paperId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:create");
  const parsed = CreatePaperInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, parsed.subjectId);

    const paperId = newId();
    await tx.paper.create({
      data: {
        id: paperId,
        instituteId: ctx.instituteId,
        subjectId: parsed.subjectId,
        classId: parsed.classId,
        title: parsed.title,
        generation: "manual",
        generationMeta: {},
        totalMarks: parsed.totalMarks,
        durationMinutes: parsed.durationMinutes,
        status: "draft",
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.paper.created",
      entityType: "paper",
      entityId: paperId,
      after: { title: parsed.title, generation: "manual" },
    });
    return { paperId };
  });
}

/**
 * Replace the draft's question list in full (builder save). Order = array
 * order; `marks_override` and `section_label` ride each line. Only drafts
 * are editable (`QBK_PAPER_NOT_DRAFT`).
 */
export async function setPaperQuestions(
  ctx: TenantContext,
  input: SetPaperQuestionsInput,
): Promise<{ paperId: string; totalMarks: number }> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = SetPaperQuestionsInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const paper = await loadPaperForWrite(tx, ctx, parsed.paperId);
    if (paper.status !== "draft") {
      throw new AppError(
        "QBK_PAPER_NOT_DRAFT",
        "Finalized papers are frozen — archive and create a corrected copy.",
        409,
      );
    }

    // Every referenced question must be a live bank row of the same subject.
    const questionIds = parsed.lines.map((line) => line.questionId);
    const questions = await tx.question.findMany({
      where: {
        id: { in: questionIds },
        subjectId: paper.subjectId,
        deletedAt: null,
      },
      select: { id: true, defaultMarks: true },
    });
    const byId = new Map(questions.map((q) => [q.id, q]));
    const missing = questionIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new AppError(
        "QBK_QUESTION_NOT_FOUND",
        "Some questions no longer exist in this subject's bank.",
        422,
        { details: { missing } },
      );
    }

    await tx.paperQuestion.deleteMany({ where: { paperId: parsed.paperId } });
    if (parsed.lines.length > 0) {
      await tx.paperQuestion.createMany({
        data: parsed.lines.map((line, index) => ({
          id: newId(),
          instituteId: ctx.instituteId,
          paperId: parsed.paperId,
          questionId: line.questionId,
          sectionLabel: line.sectionLabel,
          sortOrder: index + 1,
          marksOverride: line.marksOverride,
          createdBy: ctx.userId,
          updatedBy: ctx.userId,
        })),
      });
    }

    const totalMarks = parsed.lines.reduce(
      (sum, line) =>
        sum + (line.marksOverride ?? byId.get(line.questionId)!.defaultMarks),
      0,
    );
    await tx.paper.updateMany({
      where: { id: parsed.paperId },
      data: { updatedBy: ctx.userId },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.paper.updated",
      entityType: "paper",
      entityId: parsed.paperId,
      after: { questions: parsed.lines.length, runningTotal: totalMarks },
    });
    return { paperId: parsed.paperId, totalMarks };
  });
}

/**
 * Finalize (08 §4.3): locks the paper for print. Adopts the effective marks
 * sum as `total_marks` (the printed document must match reality) and bumps
 * `usage_count`/`last_used_at` on every included question.
 */
export async function finalizePaper(
  ctx: TenantContext,
  input: PaperIdInput,
): Promise<{ paperId: string; totalMarks: number }> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = PaperIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const paper = await loadPaperForWrite(tx, ctx, parsed.paperId);
    if (paper.status !== "draft") {
      throw new AppError(
        "QBK_PAPER_NOT_DRAFT",
        "Only draft papers can be finalized.",
        409,
      );
    }
    const lines = await tx.paperQuestion.findMany({
      where: { paperId: parsed.paperId },
      select: {
        questionId: true,
        marksOverride: true,
        question: { select: { defaultMarks: true } },
      },
    });
    if (lines.length === 0) {
      throw new AppError(
        "QBK_PAPER_EMPTY",
        "Add at least one question before finalizing.",
        422,
      );
    }

    const totalMarks = lines.reduce(
      (sum, line) => sum + (line.marksOverride ?? line.question.defaultMarks),
      0,
    );
    const now = new Date();
    await tx.paper.updateMany({
      where: { id: parsed.paperId },
      data: { status: "finalized", totalMarks, updatedBy: ctx.userId },
    });
    await tx.question.updateMany({
      where: { id: { in: lines.map((line) => line.questionId) } },
      data: { usageCount: { increment: 1 }, lastUsedAt: now },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.paper.finalized",
      entityType: "paper",
      entityId: parsed.paperId,
      after: { totalMarks, questions: lines.length },
    });
    return { paperId: parsed.paperId, totalMarks };
  });
}

/** Corrections after finalize: archive, then build a corrected copy. */
export async function archivePaper(
  ctx: TenantContext,
  input: PaperIdInput,
): Promise<{ paperId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = PaperIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const paper = await loadPaperForWrite(tx, ctx, parsed.paperId);
    if (paper.status !== "finalized") {
      throw new AppError(
        "QBK_PAPER_NOT_FINALIZED",
        "Only finalized papers can be archived.",
        409,
      );
    }
    await tx.paper.updateMany({
      where: { id: parsed.paperId },
      data: { status: "archived", updatedBy: ctx.userId },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.paper.archived",
      entityType: "paper",
      entityId: parsed.paperId,
      before: { title: paper.title },
    });
    return { paperId: parsed.paperId };
  });
}

/** Drafts only — nothing was ever printable from them. */
export async function deleteDraftPaper(
  ctx: TenantContext,
  input: PaperIdInput,
): Promise<{ paperId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:delete");
  const parsed = PaperIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const paper = await loadPaperForWrite(tx, ctx, parsed.paperId);
    if (paper.status !== "draft") {
      throw new AppError(
        "QBK_PAPER_NOT_DRAFT",
        "Finalized papers are records — archive them instead of deleting.",
        409,
      );
    }
    await tx.paperQuestion.deleteMany({ where: { paperId: parsed.paperId } });
    await tx.paper.updateMany({
      where: { id: parsed.paperId },
      data: { deletedAt: new Date(), updatedBy: ctx.userId },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.paper.deleted",
      entityType: "paper",
      entityId: parsed.paperId,
      before: { title: paper.title },
    });
    return { paperId: parsed.paperId };
  });
}
