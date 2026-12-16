import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { budgetCandidates } from "@/server/services/ai/candidates";
import {
  DEFAULT_SELECT_MODEL,
  SELECT_COST_MODEL,
  SELECT_MAX_TOKENS,
} from "@/server/services/ai/models";
import {
  AiTransportError,
  ZERO_USAGE,
  addUsage,
  type AiCandidate,
  type AiDeps,
  type AiUsage,
} from "@/server/services/ai/ports";
import { computeCostUsdMicros } from "@/server/services/ai/pricing";
import {
  appendRepairInstructions,
  formatCandidateCatalog,
  formatSelectConstraints,
  formatSyllabusContext,
} from "@/server/services/ai/prompts/syllabus-format";
import {
  PROMPT_VERSION,
  SYSTEM_PROMPT,
} from "@/server/services/ai/prompts/system.v2";
import { assertQuota } from "@/server/services/ai/quota";
import {
  PaperSelectOutputSchema,
  type PaperSelectOutput,
} from "@/server/services/ai/schemas";

import type {
  AiProgressEvent,
  AiSelectRequest,
  QuestionTypeValue,
} from "@/features/question-bank/schemas";

/**
 * SELECT mode (10 §3.1): Claude never writes question text — it selects
 * question IDS from a deterministic candidate catalog and arranges them.
 * Validation ladder (10 §5): schema → referential (every id ∈ the candidate
 * set actually sent) → arithmetic (marks sum, per-type counts) → one repair
 * retry → deterministic random-generator fallback (`fell_back`).
 *
 * Pure orchestration over the `ports.ts` seams — unit-tested with a mocked
 * transport + in-memory store.
 */

export interface SelectOutcome {
  generationId: string;
  paperId: string;
  status: "succeeded" | "fell_back";
  coverageNotes: string | null;
}

type Emit = (event: AiProgressEvent) => void;

/** Rung 2 + 3 (10 §5): returns the exact violation list for the repair turn. */
export function validateSelectOutput(
  output: PaperSelectOutput,
  request: AiSelectRequest,
  candidates: readonly AiCandidate[],
): string[] {
  const violations: string[] = [];
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));

  const seen = new Set<string>();
  const typeCounts: Record<QuestionTypeValue, number> = {
    mcq: 0,
    short: 0,
    long: 0,
    true_false: 0,
  };
  let marksSum = 0;
  for (const section of output.sections) {
    for (const line of section.questions) {
      const candidate = byId.get(line.questionId);
      if (candidate === undefined) {
        violations.push(
          `questionId ${line.questionId} is not in the catalog provided.`,
        );
        continue;
      }
      if (seen.has(line.questionId)) {
        violations.push(`questionId ${line.questionId} appears more than once.`);
        continue;
      }
      seen.add(line.questionId);
      typeCounts[candidate.questionType] += 1;
      marksSum += line.marks;
    }
  }

  if (marksSum !== request.totalMarks) {
    violations.push(
      `the marks sum to ${marksSum} but must sum to exactly ${request.totalMarks}.`,
    );
  }
  for (const type of Object.keys(request.counts) as QuestionTypeValue[]) {
    const wanted = request.counts[type];
    if (typeCounts[type] !== wanted) {
      violations.push(
        `expected ${wanted} ${type} question(s), got ${typeCounts[type]}.`,
      );
    }
  }
  return violations;
}

export function selectModelFor(selectModelSetting: string | null): string {
  if (selectModelSetting === null) return DEFAULT_SELECT_MODEL;
  return selectModelSetting === "claude-sonnet-4-6"
    ? SELECT_COST_MODEL
    : selectModelSetting;
}

export async function runSelectGeneration(
  request: AiSelectRequest,
  deps: AiDeps,
  emit: Emit = () => {},
): Promise<SelectOutcome> {
  const now = deps.now?.() ?? new Date();
  const generationId = newId();

  emit({ phase: "preparing", generationId, message: "Checking quota…" });
  const quota = await deps.store.loadQuota(now);
  assertQuota(quota);
  await deps.breaker.assertClosed();

  const model = selectModelFor(quota.selectModel);

  // Candidate pre-selection — SQL-deterministic, budgeted here (10 §3.1).
  const topics = await deps.store.loadTopics(
    request.subjectId,
    request.classId,
    request.topicIds,
  );
  const allCandidates = await deps.store.loadCandidates({
    subjectId: request.subjectId,
    classId: request.classId,
    topicIds: request.topicIds,
    neededPerType: request.counts,
  });
  const candidates = budgetCandidates(allCandidates, request.counts);
  const requestedTotal = Object.values(request.counts).reduce(
    (sum, count) => sum + count,
    0,
  );
  if (requestedTotal === 0) {
    throw new AppError(
      "QBK_AI_CONSTRAINTS_UNSATISFIABLE",
      "Request at least one question.",
      422,
    );
  }
  if (candidates.length < requestedTotal) {
    throw new AppError(
      "QBK_AI_CONSTRAINTS_UNSATISFIABLE",
      "The bank does not hold enough eligible questions for this request — " +
        "add questions or relax the constraints.",
      409,
      {
        details: { candidates: candidates.length, requested: requestedTotal },
      },
    );
  }

  await deps.store.createGeneration({
    id: generationId,
    mode: "select",
    channel: "interactive",
    model,
    subjectId: request.subjectId,
    classId: request.classId,
    testSessionId: request.testSessionId,
    constraints: request,
    candidateQuestionIds: candidates.map((candidate) => candidate.id),
    promptVersion: PROMPT_VERSION,
  });

  const system = [
    { text: SYSTEM_PROMPT, cache: "5m" as const },
    {
      text: formatSyllabusContext({ topics, exemplars: [] }),
      cache: "5m" as const,
    },
  ];
  const baseUserText = `${formatCandidateCatalog(candidates)}\n\n${formatSelectConstraints(request)}`;

  let usage: AiUsage = ZERO_USAGE;
  const finishFailed = async (errorCode: string): Promise<void> => {
    await deps.store.completeGeneration({
      generationId,
      status: "failed",
      errorCode,
      usage,
      costUsdMicros: computeCostUsdMicros(model, usage),
      model,
      period: quota.period,
    });
  };

  const attemptOnce = async (
    userText: string,
  ): Promise<
    | { kind: "ok"; output: PaperSelectOutput }
    | { kind: "invalid"; violations: string[] }
    | { kind: "unavailable" }
  > => {
    try {
      const completion = await deps.transport.complete({
        model,
        maxTokens: SELECT_MAX_TOKENS,
        system,
        userText,
        schema: PaperSelectOutputSchema,
        stream: false,
        ...(model === SELECT_COST_MODEL ? { effort: "medium" as const } : {}),
      });
      usage = addUsage(usage, completion.usage);
      await deps.breaker.recordSuccess();
      const parsed = PaperSelectOutputSchema.safeParse(completion.json);
      if (!parsed.success) {
        return {
          kind: "invalid",
          violations: ["the output did not match the required JSON schema."],
        };
      }
      const violations = validateSelectOutput(parsed.data, request, candidates);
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
        return { kind: "unavailable" };
      }
      throw error;
    }
  };

  emit({ phase: "generating", generationId, message: `Asking ${model}…` });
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

  if (result.kind !== "ok") {
    // Second failure → deterministic random fallback (10 §5), tagged
    // `fell_back` — an Anthropic incident degrades, never blocks.
    emit({
      phase: "validating",
      generationId,
      message: "Falling back to the random generator…",
    });
    try {
      const fallback = await deps.store.generateFallbackPaper(
        request,
        generationId,
      );
      await deps.store.completeGeneration({
        generationId,
        status: "fell_back",
        result: { paperId: fallback.paperId, generator: "random_fallback" },
        errorCode:
          result.kind === "unavailable"
            ? "QBK_AI_UNAVAILABLE"
            : "QBK_AI_OUTPUT_INVALID",
        usage,
        costUsdMicros: computeCostUsdMicros(model, usage),
        model,
        period: quota.period,
      });
      emit({
        phase: "fell_back",
        generationId,
        paperId: fallback.paperId,
        message: "AI was unavailable — a random paper draft was generated instead.",
      });
      return {
        generationId,
        paperId: fallback.paperId,
        status: "fell_back",
        coverageNotes: null,
      };
    } catch (fallbackError) {
      const errorCode =
        result.kind === "unavailable"
          ? "QBK_AI_UNAVAILABLE"
          : "QBK_AI_OUTPUT_INVALID";
      await finishFailed(errorCode);
      if (fallbackError instanceof AppError) throw fallbackError;
      throw new AppError(
        errorCode,
        result.kind === "unavailable"
          ? "AI generation is unavailable and the fallback failed."
          : "The AI output failed validation twice and the fallback failed.",
        result.kind === "unavailable" ? 503 : 502,
      );
    }
  }

  emit({ phase: "saving", generationId, message: "Saving the draft paper…" });
  const { paperId } = await deps.store.createAiPaper({
    generationId,
    model,
    title: request.title,
    durationMinutes: request.durationMinutes,
    subjectId: request.subjectId,
    classId: request.classId,
    sections: result.output.sections.map((section) => ({
      label: section.title,
      questions: [...section.questions]
        .sort((a, b) => a.order - b.order)
        .map((line) => ({ questionId: line.questionId, marks: line.marks })),
    })),
  });
  await deps.store.completeGeneration({
    generationId,
    status: "succeeded",
    result: { paperId, coverageNotes: result.output.coverageNotes },
    usage,
    costUsdMicros: computeCostUsdMicros(model, usage),
    model,
    period: quota.period,
  });

  emit({ phase: "done", generationId, paperId });
  return {
    generationId,
    paperId,
    status: "succeeded",
    coverageNotes: result.output.coverageNotes,
  };
}
