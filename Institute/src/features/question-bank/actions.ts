"use server";

import { updateTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  getAiAvailability,
} from "@/server/services/ai/ai-paper-service";
import {
  approveQuestionDraft,
  rejectQuestionDraft,
} from "@/server/services/ai/review";
import { generateRandomPaper } from "@/server/services/question-bank/generate";
import {
  archivePaper,
  createPaper,
  deleteDraftPaper,
  finalizePaper,
  setPaperQuestions,
} from "@/server/services/question-bank/papers";
import {
  createQuestion,
  deleteQuestion,
  updateQuestion,
} from "@/server/services/question-bank/questions";
import {
  getPaper,
  getQuestion,
  listAiDrafts,
  listPapers,
  listQuestions,
  listTopics,
} from "@/server/services/question-bank/read";
import {
  createTopic,
  deleteTopic,
  updateTopic,
} from "@/server/services/question-bank/topics";

import type {
  AiAvailabilityDto,
  AiDraftDto,
  ApproveDraftInput,
  BlueprintInput,
  CreatePaperInput,
  PaperDetailDto,
  PaperIdInput,
  PaperListItemDto,
  QuestionDetailDto,
  QuestionFilters,
  QuestionIdInput,
  QuestionInput,
  QuestionListItemDto,
  QuestionMutationResult,
  RejectDraftInput,
  SetPaperQuestionsInput,
  TopicDto,
  TopicIdInput,
  TopicInput,
  UpdateQuestionInput,
  UpdateTopicInput,
} from "./schemas";

/**
 * Question-bank Server Actions (03 §10.2 — ONLINE-ONLY module, sync spec
 * §10): every intent here is an SA; nothing rides the offline outbox. The
 * only entries that are NOT actions are the two AI Route Handlers (long-
 * lived NDJSON stream + its poll fallback) and the paper PDF export.
 *
 * Mutations invalidate `question-bank:{iid}` and the qualified
 * `question-bank:{iid}:questions:{subjectId}` tag (03 §4.1 grammar) with
 * `updateTag` — read-your-own-writes for any cached browse scope.
 */

type Ctx = Awaited<ReturnType<typeof buildTenantContext>>;

async function run<T>(
  fn: (ctx: Ctx) => Promise<T>,
  invalidate?: (instituteId: string) => void,
): Promise<ActionResult<T>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const data = await fn(ctx);
    invalidate?.(ctx.instituteId);
    return ok(data);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

const invalidateBank =
  (subjectId?: string) =>
  (instituteId: string): void => {
    updateTag(cacheTagFor("question-bank", instituteId));
    if (subjectId !== undefined) {
      updateTag(
        cacheTagFor("question-bank", instituteId, `questions:${subjectId}`),
      );
    }
  };

/* ─── Topics ──────────────────────────────────────────────────────────────── */

export async function createTopicAction(
  input: TopicInput,
): Promise<ActionResult<{ topicId: string }>> {
  return run((ctx) => createTopic(ctx, input), invalidateBank(input.subjectId));
}

export async function updateTopicAction(
  input: UpdateTopicInput,
): Promise<ActionResult<{ topicId: string }>> {
  return run((ctx) => updateTopic(ctx, input), invalidateBank());
}

export async function deleteTopicAction(
  input: TopicIdInput,
): Promise<ActionResult<{ topicId: string }>> {
  return run((ctx) => deleteTopic(ctx, input), invalidateBank());
}

export async function listTopicsAction(filters: {
  subjectId?: string;
  classId?: string;
}): Promise<ActionResult<TopicDto[]>> {
  return run((ctx) => listTopics(ctx, filters));
}

/* ─── Questions ───────────────────────────────────────────────────────────── */

export async function createQuestionAction(
  input: QuestionInput,
): Promise<ActionResult<QuestionMutationResult>> {
  return run(
    (ctx) => createQuestion(ctx, input),
    invalidateBank(input.subjectId),
  );
}

export async function updateQuestionAction(
  input: UpdateQuestionInput,
): Promise<ActionResult<QuestionMutationResult>> {
  return run(
    (ctx) => updateQuestion(ctx, input),
    invalidateBank(input.question.subjectId),
  );
}

export async function deleteQuestionAction(
  input: QuestionIdInput,
): Promise<ActionResult<{ questionId: string }>> {
  return run((ctx) => deleteQuestion(ctx, input), invalidateBank());
}

export async function listQuestionsAction(
  filters: QuestionFilters,
): Promise<ActionResult<QuestionListItemDto[]>> {
  return run((ctx) => listQuestions(ctx, filters));
}

export async function getQuestionAction(
  input: QuestionIdInput,
): Promise<ActionResult<QuestionDetailDto>> {
  return run((ctx) => getQuestion(ctx, input.questionId));
}

/* ─── Papers (manual builder + random blueprint) ─────────────────────────── */

export async function createPaperAction(
  input: CreatePaperInput,
): Promise<ActionResult<{ paperId: string }>> {
  return run((ctx) => createPaper(ctx, input), invalidateBank(input.subjectId));
}

export async function setPaperQuestionsAction(
  input: SetPaperQuestionsInput,
): Promise<ActionResult<{ paperId: string; totalMarks: number }>> {
  return run((ctx) => setPaperQuestions(ctx, input), invalidateBank());
}

export async function finalizePaperAction(
  input: PaperIdInput,
): Promise<ActionResult<{ paperId: string; totalMarks: number }>> {
  return run((ctx) => finalizePaper(ctx, input), invalidateBank());
}

export async function archivePaperAction(
  input: PaperIdInput,
): Promise<ActionResult<{ paperId: string }>> {
  return run((ctx) => archivePaper(ctx, input), invalidateBank());
}

export async function deleteDraftPaperAction(
  input: PaperIdInput,
): Promise<ActionResult<{ paperId: string }>> {
  return run((ctx) => deleteDraftPaper(ctx, input), invalidateBank());
}

export async function generateRandomPaperAction(
  input: BlueprintInput,
): Promise<ActionResult<{ paperId: string; totalMarks: number; seed: number }>> {
  return run(
    (ctx) => generateRandomPaper(ctx, input),
    invalidateBank(input.subjectId),
  );
}

export async function listPapersAction(filters: {
  subjectId?: string;
  classId?: string;
}): Promise<ActionResult<PaperListItemDto[]>> {
  return run((ctx) => listPapers(ctx, filters));
}

export async function getPaperAction(
  input: PaperIdInput,
): Promise<ActionResult<PaperDetailDto>> {
  return run((ctx) => getPaper(ctx, input.paperId));
}

/* ─── AI review queue (10 §7 — quick transactional mutations are SAs) ────── */

export async function approveQuestionDraftAction(
  input: ApproveDraftInput,
): Promise<ActionResult<{ draftId: string; questionId: string }>> {
  return run((ctx) => approveQuestionDraft(ctx, input), invalidateBank());
}

export async function rejectQuestionDraftAction(
  input: RejectDraftInput,
): Promise<ActionResult<{ draftId: string }>> {
  return run((ctx) => rejectQuestionDraft(ctx, input), invalidateBank());
}

export async function listAiDraftsAction(filters: {
  status?: "pending" | "approved" | "rejected";
}): Promise<ActionResult<AiDraftDto[]>> {
  return run((ctx) => listAiDrafts(ctx, filters));
}

export async function getAiAvailabilityAction(): Promise<
  ActionResult<AiAvailabilityDto>
> {
  return run((ctx) => getAiAvailability(ctx));
}
