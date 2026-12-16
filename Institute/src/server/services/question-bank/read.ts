import "server-only";

import { notFoundError } from "@/lib/errors";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { stemPreview } from "@/server/services/question-bank/sanitize";
import {
  requireQuestionBankPermission,
  resolveSubjectScope,
  subjectScopeFilter,
} from "@/server/services/question-bank/scope";

import {
  QuestionFiltersSchema,
  type AiDraftDto,
  type PaperDetailDto,
  type PaperListItemDto,
  type QuestionDetailDto,
  type QuestionFilters,
  type QuestionListItemDto,
  type TopicDto,
} from "@/features/question-bank/schemas";

/**
 * Question-bank reads (08 §4) — Server-Action reads for the online-only
 * screens (category O: nothing here has a Dexie mirror). Teacher scope
 * filters every list to assigned subjects (ADR-5 row 10 "(own)").
 */

export async function listTopics(
  ctx: TenantContext,
  filters: { subjectId?: string; classId?: string } = {},
): Promise<TopicDto[]> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    const rows = await tx.topic.findMany({
      where: {
        deletedAt: null,
        subjectId: subjectScopeFilter(scope, filters.subjectId),
        ...(filters.classId !== undefined
          ? { OR: [{ classId: filters.classId }, { classId: null }] }
          : {}),
      },
      select: {
        id: true,
        subjectId: true,
        classId: true,
        name: true,
        _count: { select: { questions: { where: { deletedAt: null } } } },
      },
      orderBy: [{ name: "asc" }],
    });
    return rows.map((row) => ({
      id: row.id,
      subjectId: row.subjectId,
      classId: row.classId,
      name: row.name,
      questionCount: row._count.questions,
    }));
  });
}

export async function listQuestions(
  ctx: TenantContext,
  filters: QuestionFilters,
): Promise<QuestionListItemDto[]> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  const parsed = QuestionFiltersSchema.parse(filters);

  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    const rows = await tx.question.findMany({
      where: {
        deletedAt: null,
        subjectId: subjectScopeFilter(scope, parsed.subjectId),
        ...(parsed.topicId !== undefined ? { topicId: parsed.topicId } : {}),
        ...(parsed.questionType !== undefined
          ? { questionType: parsed.questionType }
          : {}),
        ...(parsed.difficulty !== undefined
          ? { difficulty: parsed.difficulty }
          : {}),
        // Class narrows via the topic taxonomy (questions carry no class).
        ...(parsed.classId !== undefined
          ? { topic: { OR: [{ classId: parsed.classId }, { classId: null }] } }
          : {}),
      },
      select: {
        id: true,
        subjectId: true,
        topicId: true,
        questionType: true,
        difficulty: true,
        body: true,
        defaultMarks: true,
        source: true,
        usageCount: true,
        lastUsedAt: true,
        topic: { select: { name: true } },
      },
      orderBy: [{ createdAt: "desc" }],
      take: 500,
    });
    return rows.map((row) => ({
      id: row.id,
      subjectId: row.subjectId,
      topicId: row.topicId,
      topicName: row.topic?.name ?? null,
      questionType: row.questionType,
      difficulty: row.difficulty,
      stemPreview: stemPreview(row.body),
      defaultMarks: row.defaultMarks,
      source: row.source,
      usageCount: row.usageCount,
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    }));
  });
}

export async function getQuestion(
  ctx: TenantContext,
  questionId: string,
): Promise<QuestionDetailDto> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  return withTenantTransaction(ctx, async (tx) => {
    const row = await tx.question.findFirst({
      where: { id: questionId, deletedAt: null },
      select: {
        id: true,
        subjectId: true,
        topicId: true,
        questionType: true,
        difficulty: true,
        body: true,
        correctBoolean: true,
        modelAnswer: true,
        defaultMarks: true,
        source: true,
        usageCount: true,
        options: {
          select: { id: true, body: true, isCorrect: true, sortOrder: true },
          orderBy: { sortOrder: "asc" },
        },
      },
    });
    if (row === null) {
      throw notFoundError("QBK_QUESTION_NOT_FOUND", "Question not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    if (scope !== null && !scope.has(row.subjectId)) {
      throw notFoundError("QBK_QUESTION_NOT_FOUND", "Question not found.");
    }
    return {
      id: row.id,
      subjectId: row.subjectId,
      topicId: row.topicId,
      questionType: row.questionType,
      difficulty: row.difficulty,
      body: row.body,
      correctBoolean: row.correctBoolean,
      modelAnswer: row.modelAnswer,
      defaultMarks: row.defaultMarks,
      source: row.source,
      usageCount: row.usageCount,
      options: row.options,
    };
  });
}

export async function listPapers(
  ctx: TenantContext,
  filters: { subjectId?: string; classId?: string } = {},
): Promise<PaperListItemDto[]> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    const rows = await tx.paper.findMany({
      where: {
        deletedAt: null,
        subjectId: subjectScopeFilter(scope, filters.subjectId),
        ...(filters.classId !== undefined ? { classId: filters.classId } : {}),
      },
      select: {
        id: true,
        subjectId: true,
        classId: true,
        title: true,
        generation: true,
        totalMarks: true,
        durationMinutes: true,
        status: true,
        createdAt: true,
        _count: { select: { paperQuestions: true } },
      },
      orderBy: [{ createdAt: "desc" }],
      take: 200,
    });
    return rows.map((row) => ({
      id: row.id,
      subjectId: row.subjectId,
      classId: row.classId,
      title: row.title,
      generation: row.generation,
      totalMarks: row.totalMarks,
      durationMinutes: row.durationMinutes,
      status: row.status,
      questionCount: row._count.paperQuestions,
      createdAt: row.createdAt.toISOString(),
    }));
  });
}

export async function getPaper(
  ctx: TenantContext,
  paperId: string,
): Promise<PaperDetailDto> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  return withTenantTransaction(ctx, async (tx) => {
    const paper = await tx.paper.findFirst({
      where: { id: paperId, deletedAt: null },
      select: {
        id: true,
        subjectId: true,
        classId: true,
        title: true,
        generation: true,
        status: true,
        totalMarks: true,
        durationMinutes: true,
        paperQuestions: {
          select: {
            questionId: true,
            sortOrder: true,
            sectionLabel: true,
            marksOverride: true,
            question: {
              select: {
                questionType: true,
                difficulty: true,
                body: true,
                defaultMarks: true,
              },
            },
          },
          orderBy: { sortOrder: "asc" },
        },
      },
    });
    if (paper === null) {
      throw notFoundError("QBK_PAPER_NOT_FOUND", "Paper not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    if (scope !== null && !scope.has(paper.subjectId)) {
      throw notFoundError("QBK_PAPER_NOT_FOUND", "Paper not found.");
    }
    return {
      id: paper.id,
      subjectId: paper.subjectId,
      classId: paper.classId,
      title: paper.title,
      generation: paper.generation,
      status: paper.status,
      totalMarks: paper.totalMarks,
      durationMinutes: paper.durationMinutes,
      lines: paper.paperQuestions.map((line) => ({
        questionId: line.questionId,
        sortOrder: line.sortOrder,
        sectionLabel: line.sectionLabel,
        marksOverride: line.marksOverride,
        marks: line.marksOverride ?? line.question.defaultMarks,
        questionType: line.question.questionType,
        difficulty: line.question.difficulty,
        stemPreview: stemPreview(line.question.body),
        defaultMarks: line.question.defaultMarks,
      })),
    };
  });
}

/** AI review queue (10 §3.2) — pending first, newest first. */
export async function listAiDrafts(
  ctx: TenantContext,
  filters: { status?: "pending" | "approved" | "rejected" } = {},
): Promise<AiDraftDto[]> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    const rows = await tx.aiQuestionDraft.findMany({
      where: {
        status: filters.status ?? "pending",
        ...(scope !== null ? { subjectId: { in: [...scope] } } : {}),
      },
      select: {
        id: true,
        generationId: true,
        subjectId: true,
        topicId: true,
        questionType: true,
        difficulty: true,
        marksSuggested: true,
        stem: true,
        options: true,
        answerKey: true,
        status: true,
        similarQuestionId: true,
        similarity: true,
        createdAt: true,
        topic: { select: { name: true } },
        similarQuestion: { select: { body: true } },
      },
      orderBy: [{ createdAt: "desc" }],
      take: 200,
    });
    return rows.map((row) => ({
      id: row.id,
      generationId: row.generationId,
      subjectId: row.subjectId,
      topicId: row.topicId,
      topicName: row.topic?.name ?? null,
      questionType: (row.questionType ?? null) as AiDraftDto["questionType"],
      difficulty: (row.difficulty ?? null) as AiDraftDto["difficulty"],
      marksSuggested: row.marksSuggested,
      stem: row.stem,
      options: Array.isArray(row.options) ? (row.options as string[]) : null,
      answerKey:
        typeof row.answerKey === "string"
          ? row.answerKey
          : JSON.stringify(row.answerKey),
      status: row.status as AiDraftDto["status"],
      similarQuestionId: row.similarQuestionId,
      similarity: row.similarity,
      similarStemPreview:
        row.similarQuestion === null
          ? null
          : stemPreview(row.similarQuestion.body),
      createdAt: row.createdAt.toISOString(),
    }));
  });
}
