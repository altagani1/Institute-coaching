import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  DRAFT_MAX_TOKENS,
  DRAFT_MODEL,
} from "@/server/services/ai/models";
import {
  AiTransportError,
  ZERO_USAGE,
  addUsage,
  type AiDeps,
  type AiTopicInfo,
  type AiUsage,
  type DraftInsert,
} from "@/server/services/ai/ports";
import { computeCostUsdMicros } from "@/server/services/ai/pricing";
import {
  appendRepairInstructions,
  formatDraftConstraints,
  formatSyllabusContext,
} from "@/server/services/ai/prompts/syllabus-format";
import {
  PROMPT_VERSION,
  SYSTEM_PROMPT,
} from "@/server/services/ai/prompts/system.v2";
import { assertQuota } from "@/server/services/ai/quota";
import {
  QuestionDraftBatchSchema,
  type QuestionDraftBatchOutput,
} from "@/server/services/ai/schemas";
import {
  SIMILARITY_FLAG_THRESHOLD,
  SIMILARITY_REJECT_THRESHOLD,
} from "@/server/services/question-bank/dedupe";
import { normalizeStem } from "@/server/services/question-bank/sanitize";

import type {
  AiDraftRequest,
  AiProgressEvent,
} from "@/features/question-bank/schemas";

/**
 * DRAFT mode (10 §3.2): Claude authors NEW schema-constrained questions that
 * land in `ai_question_drafts` with `status='pending'` — an AI-drafted
 * question can NEVER appear on a live paper without an explicit approval
 * row. Ladder (10 §5): schema (Zod refines) → referential (topicId ∈ the
 * prompt's topic list) → one repair retry → reject; then per-draft trigram
 * dedupe: >0.85 auto-rejected, 0.55–0.85 flagged for side-by-side review.
 */

export interface DraftOutcome {
  generationId: string;
  draftIds: string[];
  autoRejected: number;
  flagged: number;
}

type Emit = (event: AiProgressEvent) => void;

/** Rung 2 for DRAFT: every topicId must come from the prompt's topic list. */
export function validateDraftOutput(
  output: QuestionDraftBatchOutput,
  request: AiDraftRequest,
  topics: readonly AiTopicInfo[],
): string[] {
  const topicIds = new Set(topics.map((topic) => topic.id));
  const allowedTypes = new Set(request.questionTypes);
  const violations: string[] = [];
  output.questions.forEach((draft, index) => {
    if (!topicIds.has(draft.topicId)) {
      violations.push(
        `question ${index + 1}: topicId ${draft.topicId} is not one of the provided topic ids.`,
      );
    }
    if (!allowedTypes.has(draft.type)) {
      violations.push(
        `question ${index + 1}: type '${draft.type}' was not requested.`,
      );
    }
  });
  if (output.questions.length !== request.questionCount) {
    violations.push(
      `expected exactly ${request.questionCount} questions, got ${output.questions.length}.`,
    );
  }
  return violations;
}

export async function runDraftGeneration(
  request: AiDraftRequest,
  deps: AiDeps,
  emit: Emit = () => {},
): Promise<DraftOutcome> {
  const now = deps.now?.() ?? new Date();
  const generationId = newId();

  emit({ phase: "preparing", generationId, message: "Checking quota…" });
  const quota = await deps.store.loadQuota(now);
  assertQuota(quota);
  await deps.breaker.assertClosed();

  const topics = await deps.store.loadTopics(
    request.subjectId,
    request.classId,
    request.topicIds,
  );
  if (topics.length === 0) {
    throw new AppError(
      "QBK_AI_CONSTRAINTS_UNSATISFIABLE",
      "None of the selected topics exist for this subject — create topics first.",
      422,
    );
  }
  const exemplars = await deps.store.loadExemplars(
    request.subjectId,
    topics.map((topic) => topic.id),
    3,
  );

  await deps.store.createGeneration({
    id: generationId,
    mode: "draft",
    channel: "interactive",
    model: DRAFT_MODEL,
    subjectId: request.subjectId,
    classId: request.classId,
    testSessionId: null,
    constraints: request,
    candidateQuestionIds: [],
    promptVersion: PROMPT_VERSION,
  });

  const system = [
    { text: SYSTEM_PROMPT, cache: "5m" as const },
    { text: formatSyllabusContext({ topics, exemplars }), cache: "5m" as const },
  ];
  const baseUserText = formatDraftConstraints(request);

  let usage: AiUsage = ZERO_USAGE;
  const fail = async (errorCode: string, message: string, status: number) => {
    await deps.store.completeGeneration({
      generationId,
      status: "failed",
      errorCode,
      usage,
      costUsdMicros: computeCostUsdMicros(DRAFT_MODEL, usage),
      model: DRAFT_MODEL,
      period: quota.period,
    });
    return new AppError(errorCode as `QBK_${string}`, message, status);
  };

  const attemptOnce = async (
    userText: string,
  ): Promise<
    | { kind: "ok"; output: QuestionDraftBatchOutput }
    | { kind: "invalid"; violations: string[] }
    | { kind: "unavailable"; message: string }
  > => {
    try {
      // DRAFT calls stream (10 §3.2): outputs reach 6–8K tokens incl.
      // thinking; streaming avoids SDK HTTP timeouts.
      const completion = await deps.transport.complete({
        model: DRAFT_MODEL,
        maxTokens: DRAFT_MAX_TOKENS,
        system,
        userText,
        schema: QuestionDraftBatchSchema,
        stream: true,
      });
      usage = addUsage(usage, completion.usage);
      await deps.breaker.recordSuccess();
      const parsed = QuestionDraftBatchSchema.safeParse(completion.json);
      if (!parsed.success) {
        return {
          kind: "invalid",
          violations: ["the output did not match the required JSON schema."],
        };
      }
      const violations = validateDraftOutput(parsed.data, request, topics);
      return violations.length === 0
        ? { kind: "ok", output: parsed.data }
        : { kind: "invalid", violations };
    } catch (error) {
      if (error instanceof AiTransportError) {
        if (error.terminal) {
          return { kind: "invalid", violations: [error.message] };
        }
        if (error.status === null || error.status >= 500) {
          await deps.breaker.recordFailure();
        }
        return { kind: "unavailable", message: error.message };
      }
      throw error;
    }
  };

  emit({
    phase: "generating",
    generationId,
    message: `Drafting ${request.questionCount} question(s) with ${DRAFT_MODEL}…`,
  });
  let result = await attemptOnce(baseUserText);
  if (result.kind === "invalid") {
    emit({
      phase: "validating",
      generationId,
      message: "Output failed validation — one repair retry…",
    });
    result = await attemptOnce(
      appendRepairInstructions(baseUserText, result.violations),
    );
  }

  if (result.kind === "unavailable") {
    throw await fail(
      "QBK_AI_UNAVAILABLE",
      "AI generation is temporarily unavailable — try again shortly.",
      503,
    );
  }
  if (result.kind === "invalid") {
    throw await fail(
      "QBK_AI_OUTPUT_INVALID",
      "The AI output failed validation twice — no drafts were saved.",
      502,
    );
  }

  // Rung 4 — per-draft trigram dedupe against the bank (10 §5).
  emit({
    phase: "validating",
    generationId,
    message: "Checking drafts against the bank for duplicates…",
  });
  let autoRejected = 0;
  let flagged = 0;
  const inserts: DraftInsert[] = [];
  for (const draft of result.output.questions) {
    const similar = await deps.store.findSimilar(
      request.subjectId,
      normalizeStem(draft.stem),
    );
    const isDuplicate =
      similar !== null && similar.similarity > SIMILARITY_REJECT_THRESHOLD;
    const isFlagged =
      similar !== null &&
      !isDuplicate &&
      similar.similarity >= SIMILARITY_FLAG_THRESHOLD;
    if (isDuplicate) autoRejected += 1;
    if (isFlagged) flagged += 1;
    inserts.push({
      subjectId: request.subjectId,
      topicId: draft.topicId,
      questionType: draft.type,
      difficulty: draft.difficulty,
      marksSuggested: draft.marksSuggested,
      stem: draft.stem,
      options: draft.options,
      answerKey:
        draft.type === "mcq" && draft.options !== null
          ? (draft.options[draft.correctOption ?? 0] ?? draft.answerKey)
          : draft.answerKey,
      status: isDuplicate ? "rejected" : "pending",
      similarQuestionId: similar?.id ?? null,
      similarity: similar?.similarity ?? null,
      reviewNote: isDuplicate
        ? `Auto-rejected as a near-duplicate (similarity ${similar.similarity.toFixed(2)}).`
        : null,
    });
  }

  emit({ phase: "saving", generationId, message: "Saving drafts for review…" });
  const draftIds = await deps.store.insertDrafts(generationId, inserts);
  await deps.store.completeGeneration({
    generationId,
    status: "succeeded",
    result: { draftIds, autoRejected, flagged },
    usage,
    costUsdMicros: computeCostUsdMicros(DRAFT_MODEL, usage),
    model: DRAFT_MODEL,
    period: quota.period,
  });

  emit({ phase: "done", generationId, draftIds });
  return { generationId, draftIds, autoRejected, flagged };
}
