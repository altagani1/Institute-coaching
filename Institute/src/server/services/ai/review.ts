import "server-only";

import { AppError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  normalizeStem,
  sanitizeRichText,
} from "@/server/services/question-bank/sanitize";
import {
  assertSubjectInScope,
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

import {
  ApproveDraftInputSchema,
  RejectDraftInputSchema,
  type ApproveDraftInput,
  type RejectDraftInput,
} from "@/features/question-bank/schemas";

/**
 * AI draft review queue (10 §3.2/§9 — teacher-in-the-loop, MANDATORY human
 * gate): approval inserts into `questions` with `source='ai'` + provenance
 * and marks the draft `approved` in ONE transaction; rejection is terminal
 * but keeps the row (training signal + audit). Double review ⇒
 * `QBK_DRAFT_ALREADY_REVIEWED`. Edit-then-approve applies reviewer
 * corrections at approval time.
 */

interface DraftRow {
  id: string;
  generationId: string;
  subjectId: string | null;
  topicId: string | null;
  questionType: string | null;
  difficulty: string | null;
  marksSuggested: number | null;
  stem: string | null;
  options: unknown;
  answerKey: unknown;
  status: string;
}

const QUESTION_TYPES = ["mcq", "short", "long", "true_false"] as const;
const DIFFICULTIES = ["easy", "medium", "hard"] as const;

function narrow<T extends string>(
  value: string | null,
  allowed: readonly T[],
  field: string,
): T {
  if (value !== null && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new AppError(
    "QBK_DRAFT_INCOMPLETE",
    `This draft is missing a valid '${field}' and cannot be approved as-is.`,
    422,
  );
}

export async function approveQuestionDraft(
  ctx: TenantContext,
  input: ApproveDraftInput,
): Promise<{ draftId: string; questionId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = ApproveDraftInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const draft = (await tx.aiQuestionDraft.findFirst({
      where: { id: parsed.draftId },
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
      },
    })) as DraftRow | null;
    if (draft === null) {
      throw notFoundError("QBK_DRAFT_NOT_FOUND", "Draft not found.");
    }
    if (draft.status !== "pending") {
      throw new AppError(
        "QBK_DRAFT_ALREADY_REVIEWED",
        "This draft has already been reviewed.",
        409,
      );
    }
    if (draft.subjectId === null) {
      throw new AppError(
        "QBK_DRAFT_INCOMPLETE",
        "This draft carries no subject and cannot be approved.",
        422,
      );
    }
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, draft.subjectId);

    const questionType = narrow(draft.questionType, QUESTION_TYPES, "type");
    const difficulty = narrow(
      parsed.edits.difficulty ?? draft.difficulty,
      DIFFICULTIES,
      "difficulty",
    );
    const stemSource = parsed.edits.stem ?? draft.stem;
    if (stemSource === null || stemSource.trim() === "") {
      throw new AppError(
        "QBK_DRAFT_INCOMPLETE",
        "This draft has no question text.",
        422,
      );
    }
    const body = sanitizeRichText(stemSource);
    const topicId =
      parsed.edits.topicId !== undefined ? parsed.edits.topicId : draft.topicId;
    if (topicId !== null) {
      const topic = await tx.topic.findFirst({
        where: { id: topicId, subjectId: draft.subjectId, deletedAt: null },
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
    const defaultMarks = parsed.edits.marks ?? draft.marksSuggested ?? 1;
    const answerKeyText =
      typeof draft.answerKey === "string"
        ? draft.answerKey
        : JSON.stringify(draft.answerKey);
    const options = Array.isArray(draft.options)
      ? (draft.options as string[])
      : null;

    // Provenance: draft_id + generation_id ride the audit row; the question
    // row itself carries source='ai' (10 §3.2).
    const questionId = newId();
    await tx.question.create({
      data: {
        id: questionId,
        instituteId: ctx.instituteId,
        subjectId: draft.subjectId,
        topicId,
        questionType,
        difficulty,
        body,
        stemNormalized: normalizeStem(body),
        correctBoolean:
          questionType === "true_false"
            ? /^true$/i.test(answerKeyText.trim())
            : null,
        modelAnswer:
          questionType === "short" || questionType === "long"
            ? sanitizeRichText(answerKeyText)
            : null,
        defaultMarks,
        source: "ai",
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      },
    });
    if (questionType === "mcq" && options !== null) {
      await tx.questionOption.createMany({
        data: options.map((option, index) => ({
          id: newId(),
          instituteId: ctx.instituteId,
          questionId,
          body: sanitizeRichText(option),
          isCorrect: option === answerKeyText,
          sortOrder: index + 1,
          createdBy: ctx.userId,
          updatedBy: ctx.userId,
        })),
      });
    }

    // CAS-style claim — a concurrent reviewer loses cleanly.
    const claimed = await tx.aiQuestionDraft.updateMany({
      where: { id: parsed.draftId, status: "pending" },
      data: {
        status: "approved",
        approvedQuestionId: questionId,
        reviewedBy: ctx.userId,
        reviewedAt: new Date(),
        updatedBy: ctx.userId,
      },
    });
    if (claimed.count === 0) {
      throw new AppError(
        "QBK_DRAFT_ALREADY_REVIEWED",
        "This draft has already been reviewed.",
        409,
      );
    }

    await writeAudit(tx, ctx, {
      action: "question-bank.question_draft.approved",
      entityType: "ai_question_draft",
      entityId: parsed.draftId,
      after: {
        questionId,
        generationId: draft.generationId,
        edited: Object.keys(parsed.edits).length > 0,
      },
    });
    return { draftId: parsed.draftId, questionId };
  });
}

export async function rejectQuestionDraft(
  ctx: TenantContext,
  input: RejectDraftInput,
): Promise<{ draftId: string }> {
  requireQuestionBankPermission(ctx, "question-bank:update");
  const parsed = RejectDraftInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const draft = await tx.aiQuestionDraft.findFirst({
      where: { id: parsed.draftId },
      select: { id: true, subjectId: true, status: true, generationId: true },
    });
    if (draft === null) {
      throw notFoundError("QBK_DRAFT_NOT_FOUND", "Draft not found.");
    }
    if (draft.subjectId !== null) {
      const scope = await resolveSubjectScope(tx, ctx);
      assertSubjectInScope(scope, draft.subjectId);
    }
    const claimed = await tx.aiQuestionDraft.updateMany({
      where: { id: parsed.draftId, status: "pending" },
      data: {
        status: "rejected",
        reviewedBy: ctx.userId,
        reviewedAt: new Date(),
        reviewNote: parsed.note,
        updatedBy: ctx.userId,
      },
    });
    if (claimed.count === 0) {
      throw new AppError(
        "QBK_DRAFT_ALREADY_REVIEWED",
        "This draft has already been reviewed.",
        409,
      );
    }
    await writeAudit(tx, ctx, {
      action: "question-bank.question_draft.rejected",
      entityType: "ai_question_draft",
      entityId: parsed.draftId,
      after: { note: parsed.note, generationId: draft.generationId },
    });
    return { draftId: parsed.draftId };
  });
}
