import type { z } from "zod";

import type { CivilDate } from "@/lib/dates";

import type {
  AiSelectRequest,
  DifficultyValue,
  QuestionTypeValue,
} from "@/features/question-bank/schemas";

/**
 * AiPaperService seams (10-ai.md): the orchestrators (`question-draft.ts`,
 * `paper-select.ts`) are written against these narrow ports so the whole
 * validation ladder is unit-testable with a MOCKED SDK client and an
 * in-memory store — the real wiring lives in `client.ts` (SDK transport)
 * and `store.ts` (Prisma + RLS + audit).
 *
 * No `server-only` import: interfaces only; implementations carry the pill.
 */

/* ─── Transport (the only thing that talks to Anthropic) ─────────────────── */

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const ZERO_USAGE: AiUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

export function addUsage(a: AiUsage, b: AiUsage): AiUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Layered prompt block (10 §4): stable-first, `cache` marks breakpoints. */
export interface AiSystemBlock {
  text: string;
  cache?: "5m" | "1h";
}

export interface AiTransportRequest {
  model: string;
  maxTokens: number;
  system: AiSystemBlock[];
  /** Volatile layers (catalog + constraints) — always after the breakpoints. */
  userText: string;
  /** Structured-output schema (`output_config.format`, SDK zodOutputFormat). */
  schema: z.ZodType;
  /** DRAFT streams (long outputs — 10 §3.2); SELECT uses messages.parse. */
  stream: boolean;
  /** Sonnet SELECT lever (10 §2). */
  effort?: "medium";
}

export interface AiCompletion {
  /** Raw JSON output — Zod re-validates in-process (ladder rung 1). */
  json: unknown;
  usage: AiUsage;
  model: string;
}

/** Transport failure — `status` null for network-level errors. */
export class AiTransportError extends Error {
  constructor(
    readonly status: number | null,
    message: string,
    /** Refusal / max_tokens — terminal for the attempt (10 §5 rung 1). */
    readonly terminal = false,
  ) {
    super(message);
    this.name = "AiTransportError";
  }
}

export interface AiTransport {
  complete(request: AiTransportRequest): Promise<AiCompletion>;
}

/* ─── Circuit breaker (10 §5) ────────────────────────────────────────────── */

export interface CircuitBreaker {
  /** Throws `QBK_AI_UNAVAILABLE` (503) while the circuit is open. */
  assertClosed(): Promise<void>;
  /** Record a 5xx/529; opens the circuit after 3 consecutive failures. */
  recordFailure(): Promise<void>;
  recordSuccess(): Promise<void>;
}

/* ─── Persistence store ──────────────────────────────────────────────────── */

export interface QuotaState {
  enabled: boolean;
  timezone: string;
  /** First-of-month civil date in the institute timezone (ADR-8). */
  period: CivilDate;
  generationsUsed: number;
  generationLimit: number;
  costUsedUsdMicros: bigint;
  costCeilingUsdMicros: bigint;
  /** `institute_settings.ai_select_model` override (10 §2). */
  selectModel: string | null;
}

export interface AiTopicInfo {
  id: string;
  name: string;
  classId: string | null;
}

export interface AiExemplar {
  topicId: string | null;
  questionType: QuestionTypeValue;
  stem: string;
}

export interface AiCandidate {
  id: string;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  topicId: string | null;
  topicName: string | null;
  defaultMarks: number;
  /** ~15-word plain-text preview (context budget — 10 §3.1). */
  stemPreview: string;
  usageCount: number;
}

export interface GenerationSeed {
  id: string;
  mode: "select" | "draft";
  channel: "interactive" | "batch";
  model: string;
  subjectId: string;
  classId: string;
  testSessionId: string | null;
  constraints: unknown;
  candidateQuestionIds: string[];
  promptVersion: string;
}

export interface GenerationCompletion {
  generationId: string;
  status: "succeeded" | "failed" | "fell_back";
  result?: unknown;
  errorCode?: string;
  /** Present when a model call actually happened (usage is recorded then). */
  usage?: AiUsage;
  costUsdMicros?: bigint;
  model?: string;
  period: CivilDate;
}

export interface DraftInsert {
  subjectId: string;
  topicId: string | null;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  marksSuggested: number;
  stem: string;
  options: string[] | null;
  answerKey: string;
  status: "pending" | "rejected";
  similarQuestionId: string | null;
  similarity: number | null;
  reviewNote: string | null;
}

export interface SelectPaperInsert {
  generationId: string;
  model: string;
  title: string;
  durationMinutes: number;
  subjectId: string;
  classId: string;
  sections: {
    label: string;
    questions: { questionId: string; marks: number }[];
  }[];
}

export interface AiStore {
  loadQuota(now: Date): Promise<QuotaState>;
  loadTopics(
    subjectId: string,
    classId: string,
    topicIds: string[],
  ): Promise<AiTopicInfo[]>;
  loadExemplars(
    subjectId: string,
    topicIds: string[],
    limitPerTopic: number,
  ): Promise<AiExemplar[]>;
  loadCandidates(args: {
    subjectId: string;
    classId: string;
    topicIds: string[];
    neededPerType: Partial<Record<QuestionTypeValue, number>>;
  }): Promise<AiCandidate[]>;
  findSimilar(
    subjectId: string,
    stemNormalized: string,
  ): Promise<{ id: string; similarity: number } | null>;
  createGeneration(seed: GenerationSeed): Promise<void>;
  completeGeneration(completion: GenerationCompletion): Promise<void>;
  insertDrafts(generationId: string, drafts: DraftInsert[]): Promise<string[]>;
  createAiPaper(insert: SelectPaperInsert): Promise<{ paperId: string }>;
  /** Bridge to the doc-08 random generator (10 §5 fallback). */
  generateFallbackPaper(
    request: AiSelectRequest,
    generationId: string,
  ): Promise<{ paperId: string }>;
}

export interface AiDeps {
  transport: AiTransport;
  store: AiStore;
  breaker: CircuitBreaker;
  now?: () => Date;
}
