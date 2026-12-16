import { z } from "zod";

/**
 * AI output schemas (10 §3): structured outputs guarantee schema-shaped
 * JSON; these Zod shapes re-validate in-process (ladder rung 1). Structured
 * outputs don't enforce numeric/array-length constraints server-side — the
 * SDK strips those — so the refines here are load-bearing: a failed refine
 * feeds the repair retry (10 §5).
 */

/* ─── SELECT mode (10 §3.1) ──────────────────────────────────────────────── */

export const PaperSelectOutputSchema = z.object({
  sections: z.array(
    z.object({
      title: z.string(),
      instructions: z.string(),
      questions: z.array(
        z.object({
          /** MUST exist in the candidate set actually sent (rung 2). */
          questionId: z.string(),
          marks: z.number().int().positive(),
          order: z.number().int(),
        }),
      ),
    }),
  ),
  totalMarks: z.number().int(),
  /** Claude's self-report on constraint satisfaction — surfaced, not trusted. */
  coverageNotes: z.string(),
});
export type PaperSelectOutput = z.infer<typeof PaperSelectOutputSchema>;

/* ─── DRAFT mode (10 §3.2) ───────────────────────────────────────────────── */

export const QuestionDraftSchema = z
  .object({
    type: z.enum(["mcq", "short", "long", "true_false"]),
    stem: z.string().min(1),
    /** Exactly 4 for mcq — enforced by the refine below, not the API. */
    options: z.array(z.string()).nullable(),
    /** Index into options (mcq only). */
    correctOption: z.number().int().nullable(),
    /** Model answer / marking points. */
    answerKey: z.string(),
    marksSuggested: z.number().int().positive(),
    difficulty: z.enum(["easy", "medium", "hard"]),
    /** Must be a topic id given in the prompt (rung 2). */
    topicId: z.string(),
  })
  .refine(
    (draft) =>
      draft.type !== "mcq" ||
      (draft.options !== null &&
        draft.options.length === 4 &&
        draft.correctOption !== null &&
        draft.correctOption >= 0 &&
        draft.correctOption < draft.options.length),
    {
      message:
        "An mcq draft must carry exactly 4 options and a valid correctOption index.",
    },
  )
  .refine(
    (draft) =>
      draft.type === "mcq" ||
      (draft.options === null && draft.correctOption === null),
    { message: "Only mcq drafts may carry options/correctOption." },
  );
export type QuestionDraftOutput = z.infer<typeof QuestionDraftSchema>;

export const QuestionDraftBatchSchema = z.object({
  questions: z.array(QuestionDraftSchema).min(1),
});
export type QuestionDraftBatchOutput = z.infer<typeof QuestionDraftBatchSchema>;
