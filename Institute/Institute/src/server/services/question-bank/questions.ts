import "server-only";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import { findMostSimilarQuestion } from "@/server/services/question-bank/dedupe";
import {
  normalizeStem,
  sanitizeRichText,
  stemPreview,
} from "@/server/services/question-bank/sanitize";
import {
  assertSubjectInScope,
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

import {
  QuestionIdInputSchema,
  QuestionInputSchema,
  UpdateQuestionInputSchema,
  type QuestionIdInput,
  type QuestionInput,
  type QuestionMutationResult,
  type UpdateQuestionInput,
} from "@/features/question-bank/schemas";

/**
 * Question CRUD (08 §4.1). Category O — online-only writes, no sync stamps.
 *
 * - Rich text: `body`/`model_answer`/options are sanitized server-side
 *   (sanitize.ts) — the Zod schema validates shape, never markup safety.
 * - `stem_normalized` is maintained on EVERY write so the trigram index and
 *   AI dedupe stay truthful.
 * - Near-duplicate warning on create is NON-BLOCKING: the result carries the
 *   best trigram hit; the teacher decides.
 * - Deleting a question referenced by any paper is blocked
 *   (`QBK_QUESTION_IN_USE`) — finalized papers must stay reprintable.
 */

interface NormalizedQuestion {
  subjectId: string;
  topicId: string | null;
  questionType: QuestionInput["questionType"];
  difficulty: QuestionInput["difficulty"];
  body: string;
  stemNormalized: string;
  correctBoolean: boolean | null;
  modelAnswer: string | null;
  defaultMarks: number;
  options: { body: string; isCorrect: boolean }[];
}

/** Sanitize + derive the storage shape from a validated input. */
function normalizeInput(input: QuestionInput): NormalizedQuestion {
  const body = sanitizeRichText(input.body);
  if (body.length === 0) {
    throw new AppError(
      "QBK_STEM_EMPTY",
      "The question text is empty after sanitization.",
      422,
    );
  }
  return {
    subjectId: input.subjectId,
    topicId: input.topicId,
    questionType: input.questionType,
    difficulty: input.difficulty,
    body,
    stemNormalized: normalizeStem(body),
    correctBoolean:
      input.questionType === "true_false" ? input.correctBoolean : null,
    modelAnswer:
      input.questionType === "short" || input.questionType === "long"
        ? input.modelAnswer === null
          ? null
          : sanitizeRichText(input.modelAnswer)
        : null,
    defaultMarks: input.defaultMarks,
    options:
      input.questionType === "mcq"
        ? input.options.map((option) => ({
            body: sanitizeRichText(option.body),
            isCorrect: option.isCorrect,
          }))
        : [],
  };
}

async function assertTopicBelongsToSubject(
  tx: TenantTransaction,
  topicId: string | null,
  subjectId: string,
): Promise<void> {
  if (topicId === null) return;
  const topic = await tx.topic.findFirst({
    where: { id: topicId, subjectId, deletedAt: null },
    select: { id: true },
  });
  if (topic === null) {
    throw new AppError(
      "QBK_TOPIC_NOT_FOUND",
      "The topic does not exist for this subject.",
      422,
    );
  }
}

export async function createQuestion(
  ctx: TenantContext,
  input: QuestionInput,
): Promise<QuestionMutationResult> {
  requireQuestionBankPermission(ctx, "question-bank:create");
  const normalized = normalizeInput(QuestionInputSchema.parse(input));

  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, normalized.subjectId);
    await assertTopicBelongsToSubject(
      tx,
      normalized.topicId,
      normalized.subjectId,
    );

    const questionId = newId();
    await tx.question.create({
      data: {
        id: questionId,
        instituteId: ctx.instituteId,
        subjectId: normalized.subjectId,
        topicId: normalized.topicId,
        questionType: normalized.questionType,
        difficulty: normalized.difficulty,
        body: normalized.body,
        stemNormalized: normalized.stemNormalized,
        correctBoolean: normalized.correctBoolean,
        modelAnswer: normalized.modelAnswer,
        defaultMarks: normalized.defaultMarks,
        source: "manual",
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      },
    });
    if (normalized.options.length > 0) {
      await tx.questionOption.createMany({
        data: normalized.options.map((option, index) => ({
          id: newId(),
          instituteId: ctx.instituteId,
          questionId,
          body: option.body,
          isCorrect: option.isCorrect,
          sortOrder: index + 1,
          createdBy: ctx.userId,
          updatedBy: ctx.userId,
        })),
      });
    }

    // Non-blocking near-duplicate check (08 §4.1) — after insert so the
    // similarity() call and the row share one round trip context.
    const similar = await findMostSimilarQuestion(tx, {
      subjectId: normalized.subjectId,
      stemNormalized: normalized.stemNormalized,
      excludeId: questionId,
    });

    await writeAudit(tx, ctx, {
      action: "question-bank.question.created",
      entityType: "question",
      entityId: questionId,
      after: {
        questionType: normalized.questionType,
        difficulty: normalized.difficulty,
        subjectId: normalized.subjectId,
        similarTo: similar?.id ?? null,
      },
    });

    return {
      questionId,
      similar:
        similar === null
          ? null
          : {
              questionId: similar.id,
              stemPreview: stemPreview(similar.body),
              similarity: similar.similarity,
            },
    };
  });
}

export async function updateQuestion(
  ctx: TenantContext,
  input: UpdateQuestionInput,
): Promise<QuestionMutationResult> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = UpdateQuestionInputSchema.parse(input);
  const normalized = normalizeInput(parsed.question);

  return withTenantTransaction(ctx, async (tx) => {
    const existing = await tx.question.findFirst({
      where: { id: parsed.questionId, deletedAt: null },
      select: { id: true, subjectId: true, questionType: true },
    });
    if (existing === null) {
      throw notFoundError("QBK_QUESTION_NOT_FOUND", "Question not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    // Both the current and the target subject must be in scope.
    assertSubjectInScope(scope, existing.subjectId);
    assertSubjectInScope(scope, normalized.subjectId);
    await assertTopicBelongsToSubject(
      tx,
      normalized.topicId,
      normalized.subjectId,
    );

    await tx.question.updateMany({
      where: { id: parsed.questionId },
      data: {
        subjectId: normalized.subjectId,
        topicId: normalized.topicId,
        questionType: normalized.questionType,
        difficulty: normalized.difficulty,
        body: normalized.body,
        stemNormalized: normalized.stemNormalized,
        correctBoolean: normalized.correctBoolean,
        modelAnswer: normalized.modelAnswer,
        defaultMarks: normalized.defaultMarks,
        updatedBy: ctx.userId,
      },
    });
    // Options: replace-in-full (bank questions are unversioned; finalized
    // papers are frozen as rendered PDFs, so edits never rewrite history).
    await tx.questionOption.deleteMany({
      where: { questionId: parsed.questionId },
    });
    if (normalized.options.length > 0) {
      await tx.questionOption.createMany({
        data: normalized.options.map((option, index) => ({
          id: newId(),
          instituteId: ctx.instituteId,
          questionId: parsed.questionId,
          body: option.body,
          isCorrect: option.isCorrect,
          sortOrder: index + 1,
          createdBy: ctx.userId,
          updatedBy: ctx.userId,
        })),
      });
    }

    await writeAudit(tx, ctx, {
      action: "question-bank.question.updated",
      entityType: "question",
      entityId: parsed.questionId,
      after: {
        questionType: normalized.questionType,
        difficulty: normalized.difficulty,
        subjectId: normalized.subjectId,
      },
    });
    return { questionId: parsed.questionId, similar: null };
  });
}

export async function deleteQuestion(
  ctx: TenantContext,
  input: QuestionIdInput,
): Promise<{ questionId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:delete");
  const parsed = QuestionIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const question = await tx.question.findFirst({
      where: { id: parsed.questionId, deletedAt: null },
      select: { id: true, subjectId: true },
    });
    if (question === null) {
      throw notFoundError("QBK_QUESTION_NOT_FOUND", "Question not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, question.subjectId);

    const references = await tx.paperQuestion.count({
      where: { questionId: parsed.questionId },
    });
    if (references > 0) {
      throw new AppError(
        "QBK_QUESTION_IN_USE",
        "This question appears on a paper and cannot be deleted.",
        409,
        { details: { paperReferences: references } },
      );
    }

    await tx.question.updateMany({
      where: { id: parsed.questionId },
      data: { deletedAt: new Date(), updatedBy: ctx.userId },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.question.deleted",
      entityType: "question",
      entityId: parsed.questionId,
    });
    return { questionId: parsed.questionId };
  });
}
