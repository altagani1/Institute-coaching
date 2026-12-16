import { z } from "zod";

/**
 * Question-bank contract (08 §4, 10-ai.md) — Zod shapes shared by the UI,
 * the Server Actions, the AI route and the server services (ADR-9 "one
 * schema, two parses"), plus the read DTOs the screens render against.
 *
 * The whole module is sync category O (online-only): no outbox shapes, no
 * mirror rows — every input here travels over a Server Action or the AI
 * Route Handler.
 */

/* -------------------------------------------------------------------------- *
 * Enum values (mirror prisma enums — 02 §9.1)
 * -------------------------------------------------------------------------- */

export const QUESTION_TYPES = ["mcq", "short", "long", "true_false"] as const;
export type QuestionTypeValue = (typeof QUESTION_TYPES)[number];

export const DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type DifficultyValue = (typeof DIFFICULTIES)[number];

export const PAPER_STATUSES = ["draft", "finalized", "archived"] as const;
export type PaperStatusValue = (typeof PAPER_STATUSES)[number];

export const PAPER_SOURCES = ["manual", "random", "ai"] as const;
export type PaperSourceValue = (typeof PAPER_SOURCES)[number];

export const QUESTION_TYPE_LABELS: Record<QuestionTypeValue, string> = {
  mcq: "MCQ",
  short: "Short answer",
  long: "Long answer",
  true_false: "True / False",
};

/* -------------------------------------------------------------------------- *
 * Topics
 * -------------------------------------------------------------------------- */

export const TopicInputSchema = z.object({
  subjectId: z.uuid(),
  /** Optional class scoping (`topics.class_id` is nullable). */
  classId: z.uuid().nullable().default(null),
  name: z.string().trim().min(1).max(120),
});
export type TopicInput = z.infer<typeof TopicInputSchema>;

export const UpdateTopicInputSchema = z.object({
  topicId: z.uuid(),
  name: z.string().trim().min(1).max(120),
});
export type UpdateTopicInput = z.infer<typeof UpdateTopicInputSchema>;

export const TopicIdInputSchema = z.object({ topicId: z.uuid() });
export type TopicIdInput = z.infer<typeof TopicIdInputSchema>;

export interface TopicDto {
  id: string;
  subjectId: string;
  classId: string | null;
  name: string;
  questionCount: number;
}

/* -------------------------------------------------------------------------- *
 * Questions (conditional fields per type — 08 §4.1)
 * -------------------------------------------------------------------------- */

const McqOptionSchema = z.object({
  body: z.string().trim().min(1).max(2000),
  isCorrect: z.boolean(),
});
export type McqOptionInput = z.infer<typeof McqOptionSchema>;

const QuestionBaseSchema = z.object({
  subjectId: z.uuid(),
  topicId: z.uuid().nullable().default(null),
  difficulty: z.enum(DIFFICULTIES),
  /** Rich-text stem (Tiptap HTML) — sanitized server-side, never trusted. */
  body: z.string().trim().min(1).max(20_000),
  defaultMarks: z.number().int().min(1).max(100),
});

/**
 * Discriminated on `questionType` so each type's conditional fields are
 * structurally required: MCQ carries 2–6 options with ≥1 correct;
 * true/false carries `correctBoolean`; short/long carry a model answer.
 */
export const QuestionInputSchema = z.discriminatedUnion("questionType", [
  QuestionBaseSchema.extend({
    questionType: z.literal("mcq"),
    options: z
      .array(McqOptionSchema)
      .min(2, "An MCQ needs at least 2 options.")
      .max(6, "An MCQ can have at most 6 options.")
      .refine((options) => options.some((option) => option.isCorrect), {
        message: "Mark at least one option as correct.",
      }),
  }),
  QuestionBaseSchema.extend({
    questionType: z.literal("true_false"),
    correctBoolean: z.boolean(),
  }),
  QuestionBaseSchema.extend({
    questionType: z.literal("short"),
    modelAnswer: z.string().trim().max(20_000).nullable().default(null),
  }),
  QuestionBaseSchema.extend({
    questionType: z.literal("long"),
    modelAnswer: z.string().trim().max(20_000).nullable().default(null),
  }),
]);
export type QuestionInput = z.infer<typeof QuestionInputSchema>;

export const UpdateQuestionInputSchema = z.object({
  questionId: z.uuid(),
  question: QuestionInputSchema,
});
export type UpdateQuestionInput = z.infer<typeof UpdateQuestionInputSchema>;

export const QuestionIdInputSchema = z.object({ questionId: z.uuid() });
export type QuestionIdInput = z.infer<typeof QuestionIdInputSchema>;

/** Bank browse filters (subject → class → topic → type → difficulty). */
export const QuestionFiltersSchema = z.object({
  subjectId: z.uuid().optional(),
  classId: z.uuid().optional(),
  topicId: z.uuid().optional(),
  questionType: z.enum(QUESTION_TYPES).optional(),
  difficulty: z.enum(DIFFICULTIES).optional(),
});
export type QuestionFilters = z.infer<typeof QuestionFiltersSchema>;

/** Non-blocking near-duplicate warning surfaced on create (08 §4.1). */
export interface SimilarQuestionWarning {
  questionId: string;
  stemPreview: string;
  similarity: number;
}

export interface QuestionMutationResult {
  questionId: string;
  /** Trigram near-duplicate hit, if any — informational, never blocking. */
  similar: SimilarQuestionWarning | null;
}

export interface QuestionListItemDto {
  id: string;
  subjectId: string;
  topicId: string | null;
  topicName: string | null;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  /** Plain-text stem preview (tags stripped, truncated). */
  stemPreview: string;
  defaultMarks: number;
  source: "manual" | "ai";
  usageCount: number;
  lastUsedAt: string | null;
}

export interface QuestionOptionDto {
  id: string;
  body: string;
  isCorrect: boolean;
  sortOrder: number;
}

export interface QuestionDetailDto {
  id: string;
  subjectId: string;
  topicId: string | null;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  body: string;
  correctBoolean: boolean | null;
  modelAnswer: string | null;
  defaultMarks: number;
  source: "manual" | "ai";
  usageCount: number;
  options: QuestionOptionDto[];
}

/* -------------------------------------------------------------------------- *
 * Papers — manual builder (08 §4.2)
 * -------------------------------------------------------------------------- */

export const CreatePaperInputSchema = z.object({
  subjectId: z.uuid(),
  classId: z.uuid(),
  title: z.string().trim().min(1).max(200),
  durationMinutes: z.number().int().min(5).max(600),
  /** Target total — the builder shows running total vs this. */
  totalMarks: z.number().int().min(1).max(1000),
});
export type CreatePaperInput = z.infer<typeof CreatePaperInputSchema>;

export const PaperLineSchema = z.object({
  questionId: z.uuid(),
  sectionLabel: z.string().trim().min(1).max(80).nullable().default(null),
  marksOverride: z.number().int().min(1).max(100).nullable().default(null),
});
export type PaperLineInput = z.infer<typeof PaperLineSchema>;

/** Replace-in-full while draft; order = array order. */
export const SetPaperQuestionsInputSchema = z.object({
  paperId: z.uuid(),
  lines: z
    .array(PaperLineSchema)
    .max(200)
    .refine(
      (lines) =>
        new Set(lines.map((line) => line.questionId)).size === lines.length,
      { message: "A question can appear on a paper only once." },
    ),
});
export type SetPaperQuestionsInput = z.infer<
  typeof SetPaperQuestionsInputSchema
>;

export const PaperIdInputSchema = z.object({ paperId: z.uuid() });
export type PaperIdInput = z.infer<typeof PaperIdInputSchema>;

export interface PaperListItemDto {
  id: string;
  subjectId: string;
  classId: string;
  title: string;
  generation: PaperSourceValue;
  totalMarks: number;
  durationMinutes: number;
  status: PaperStatusValue;
  questionCount: number;
  createdAt: string;
}

export interface PaperLineDto {
  questionId: string;
  sortOrder: number;
  sectionLabel: string | null;
  marksOverride: number | null;
  /** Effective marks: override ?? question default. */
  marks: number;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  stemPreview: string;
  defaultMarks: number;
}

export interface PaperDetailDto {
  id: string;
  subjectId: string;
  classId: string;
  title: string;
  generation: PaperSourceValue;
  status: PaperStatusValue;
  totalMarks: number;
  durationMinutes: number;
  lines: PaperLineDto[];
}

/* -------------------------------------------------------------------------- *
 * Random blueprint (08 §4.2 — deterministic constraint solver)
 * -------------------------------------------------------------------------- */

export const TopicQuotaSchema = z.object({
  topicId: z.uuid(),
  min: z.number().int().min(0).max(100),
  max: z.number().int().min(0).max(100),
});
export type TopicQuota = z.infer<typeof TopicQuotaSchema>;

export const BlueprintSectionSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    questionType: z.enum(QUESTION_TYPES),
    count: z.number().int().min(1).max(100),
    marksEach: z.number().int().min(1).max(100),
    difficultyMix: z.object({
      easy: z.number().int().min(0).max(100),
      medium: z.number().int().min(0).max(100),
      hard: z.number().int().min(0).max(100),
    }),
    topicQuotas: z.array(TopicQuotaSchema).max(30).default([]),
  })
  .refine(
    (section) =>
      section.difficultyMix.easy +
        section.difficultyMix.medium +
        section.difficultyMix.hard ===
      section.count,
    { message: "The difficulty mix must sum to the section's question count." },
  )
  .refine(
    (section) => section.topicQuotas.every((quota) => quota.min <= quota.max),
    { message: "A topic quota's min cannot exceed its max." },
  );
export type BlueprintSection = z.infer<typeof BlueprintSectionSchema>;

export const BlueprintInputSchema = z.object({
  subjectId: z.uuid(),
  classId: z.uuid(),
  title: z.string().trim().min(1).max(200),
  durationMinutes: z.number().int().min(5).max(600),
  sections: z.array(BlueprintSectionSchema).min(1).max(10),
  /** Prefer questions unused for this many days (via `last_used_at`). */
  excludeUsedWithinDays: z.number().int().min(0).max(3650).default(180),
  /** Deterministic re-runs; a random seed is minted when omitted. */
  seed: z.number().int().min(0).max(0xffffffff).optional(),
});
export type BlueprintInput = z.infer<typeof BlueprintInputSchema>;

/** `QBK_POOL_INSUFFICIENT` diagnostics — which bucket fell short (08 §4.2). */
export interface PoolShortfall {
  section: string;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  needed: number;
  available: number;
}

/* -------------------------------------------------------------------------- *
 * AI generation (10-ai.md §3) — request contract for POST /api/v1/ai/generations
 * -------------------------------------------------------------------------- */

export const AI_MODES = ["select", "draft"] as const;
export type AiModeValue = (typeof AI_MODES)[number];

/** PII-exclusion by construction (10 §9): curriculum fields only. */
export const AiGenerationRequestSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("select"),
    subjectId: z.uuid(),
    classId: z.uuid(),
    testSessionId: z.uuid().nullable().default(null),
    title: z.string().trim().min(1).max(200),
    durationMinutes: z.number().int().min(5).max(600),
    totalMarks: z.number().int().min(1).max(1000),
    topicIds: z.array(z.uuid()).max(30).default([]),
    /** Per-type question counts (0 = none of that type). */
    counts: z.object({
      mcq: z.number().int().min(0).max(100).default(0),
      short: z.number().int().min(0).max(100).default(0),
      long: z.number().int().min(0).max(100).default(0),
      true_false: z.number().int().min(0).max(100).default(0),
    }),
    difficultySplit: z
      .object({
        easy: z.number().int().min(0).max(100),
        medium: z.number().int().min(0).max(100),
        hard: z.number().int().min(0).max(100),
      })
      .refine((split) => split.easy + split.medium + split.hard === 100, {
        message: "The difficulty split must sum to 100%.",
      })
      .default({ easy: 30, medium: 50, hard: 20 }),
  }),
  z.object({
    mode: z.literal("draft"),
    subjectId: z.uuid(),
    classId: z.uuid(),
    topicIds: z.array(z.uuid()).min(1).max(30),
    questionCount: z.number().int().min(1).max(30),
    questionTypes: z.array(z.enum(QUESTION_TYPES)).min(1).default(["mcq"]),
    difficultySplit: z
      .object({
        easy: z.number().int().min(0).max(100),
        medium: z.number().int().min(0).max(100),
        hard: z.number().int().min(0).max(100),
      })
      .refine((split) => split.easy + split.medium + split.hard === 100, {
        message: "The difficulty split must sum to 100%.",
      })
      .default({ easy: 30, medium: 50, hard: 20 }),
    /** Free-text style guidance (curriculum only — no personal data). */
    guidance: z.string().trim().max(2000).default(""),
  }),
]);
export type AiGenerationRequest = z.infer<typeof AiGenerationRequestSchema>;
export type AiSelectRequest = Extract<AiGenerationRequest, { mode: "select" }>;
export type AiDraftRequest = Extract<AiGenerationRequest, { mode: "draft" }>;

/** NDJSON progress events streamed by POST /api/v1/ai/generations (10 §1). */
export const AI_PROGRESS_PHASES = [
  "queued",
  "preparing",
  "generating",
  "validating",
  "saving",
  "done",
  "fell_back",
  "failed",
] as const;
export type AiProgressPhase = (typeof AI_PROGRESS_PHASES)[number];

export interface AiProgressEvent {
  phase: AiProgressPhase;
  message?: string;
  generationId?: string;
  /** SELECT mode / fallback: the draft paper to open in the builder. */
  paperId?: string;
  /** DRAFT mode: pending review-queue entries. */
  draftIds?: string[];
  errorCode?: string;
}

export const GENERATION_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "fell_back",
] as const;
export type GenerationStatusValue = (typeof GENERATION_STATUSES)[number];

export interface AiGenerationDto {
  id: string;
  mode: AiModeValue;
  channel: "interactive" | "batch";
  model: string;
  status: GenerationStatusValue;
  subjectId: string;
  classId: string;
  result: unknown;
  errorCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsdMicros: number | null;
  createdAt: string;
}

/* -------------------------------------------------------------------------- *
 * AI review queue (ai_question_drafts — 10 §3.2)
 * -------------------------------------------------------------------------- */

export const DraftIdInputSchema = z.object({ draftId: z.uuid() });
export type DraftIdInput = z.infer<typeof DraftIdInputSchema>;

export const RejectDraftInputSchema = z.object({
  draftId: z.uuid(),
  note: z.string().trim().min(1).max(1000),
});
export type RejectDraftInput = z.infer<typeof RejectDraftInputSchema>;

/** Edit-then-approve: reviewer corrections applied at approval time. */
export const ApproveDraftInputSchema = z.object({
  draftId: z.uuid(),
  edits: z
    .object({
      stem: z.string().trim().min(1).max(20_000).optional(),
      difficulty: z.enum(DIFFICULTIES).optional(),
      topicId: z.uuid().nullable().optional(),
      marks: z.number().int().min(1).max(100).optional(),
    })
    .default({}),
});
export type ApproveDraftInput = z.infer<typeof ApproveDraftInputSchema>;

export interface AiDraftDto {
  id: string;
  generationId: string;
  subjectId: string | null;
  topicId: string | null;
  topicName: string | null;
  questionType: QuestionTypeValue | null;
  difficulty: DifficultyValue | null;
  marksSuggested: number | null;
  stem: string | null;
  options: string[] | null;
  answerKey: string;
  status: "pending" | "approved" | "rejected";
  similarQuestionId: string | null;
  similarity: number | null;
  similarStemPreview: string | null;
  createdAt: string;
}

/** Disabled-state card content (feature degrades without ANTHROPIC_API_KEY). */
export interface AiAvailabilityDto {
  available: boolean;
  reason: "ready" | "no_api_key" | "disabled_for_institute";
  generationsUsed: number;
  generationLimit: number;
}
