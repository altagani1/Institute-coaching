import type {
  AiCandidate,
  AiExemplar,
  AiTopicInfo,
} from "@/server/services/ai/ports";

import type {
  AiDraftRequest,
  AiSelectRequest,
} from "@/features/question-bank/schemas";

/**
 * Layer 2/3/4 serialization (10 §4): the syllabus context (cached — changes
 * only when the bank changes) is serialized DETERMINISTICALLY (topics sorted
 * by id, fixed field order) so byte-identical inputs produce byte-identical
 * prompts; the candidate catalog and constraints are volatile and always
 * render after the cache breakpoints.
 *
 * PII exclusion by construction (10 §9): these functions accept curriculum
 * shapes only — no student/guardian/teacher entity can structurally reach a
 * prompt.
 */

/** Layer 2 — subject/class topic outline + approved exemplars (cached). */
export function formatSyllabusContext(args: {
  topics: readonly AiTopicInfo[];
  exemplars: readonly AiExemplar[];
}): string {
  const topics = [...args.topics].sort((a, b) => a.id.localeCompare(b.id));
  const lines: string[] = ["## Syllabus topics", ""];
  for (const topic of topics) {
    lines.push(`- ${topic.id} :: ${topic.name}`);
  }
  if (args.exemplars.length > 0) {
    lines.push("", "## Approved exemplar questions (style anchors)", "");
    const sorted = [...args.exemplars].sort(
      (a, b) =>
        (a.topicId ?? "").localeCompare(b.topicId ?? "") ||
        a.stem.localeCompare(b.stem),
    );
    for (const exemplar of sorted) {
      lines.push(
        `- [${exemplar.questionType}] (topic ${exemplar.topicId ?? "general"}) ${exemplar.stem}`,
      );
    }
  }
  return lines.join("\n");
}

/** Layer 3 — ≤400 catalog lines, ~50 tokens each (10 §3.1). */
export function formatCandidateCatalog(
  candidates: readonly AiCandidate[],
): string {
  const lines: string[] = ["## Question catalog", ""];
  for (const candidate of candidates) {
    lines.push(
      `${candidate.id} | ${candidate.questionType} | ${candidate.difficulty} | ` +
        `topic:${candidate.topicId ?? "general"} | marks:${candidate.defaultMarks} | ` +
        candidate.stemPreview,
    );
  }
  return lines.join("\n");
}

/** Layer 4 — SELECT constraints (volatile, always last). */
export function formatSelectConstraints(request: AiSelectRequest): string {
  const counts = Object.entries(request.counts)
    .filter(([, count]) => count > 0)
    .map(([type, count]) => `${type}: ${count}`)
    .join(", ");
  return [
    "## Task: compose a paper from the catalog above",
    "",
    `Title: ${request.title}`,
    `Total marks: ${request.totalMarks}`,
    `Duration: ${request.durationMinutes} minutes`,
    `Question counts — ${counts}`,
    `Difficulty distribution — easy ${request.difficultySplit.easy}%, ` +
      `medium ${request.difficultySplit.medium}%, hard ${request.difficultySplit.hard}%`,
    request.topicIds.length > 0
      ? `Restrict to topics: ${[...request.topicIds].sort().join(", ")}`
      : "Cover the syllabus topics broadly.",
    "",
    "Select question ids from the catalog only. The marks you assign each " +
      "question must sum exactly to the total. Group into sections by type.",
  ].join("\n");
}

/** Layer 4 — DRAFT constraints (volatile, always last). */
export function formatDraftConstraints(request: AiDraftRequest): string {
  return [
    "## Task: author new candidate questions",
    "",
    `Author exactly ${request.questionCount} questions.`,
    `Allowed types: ${[...request.questionTypes].sort().join(", ")}`,
    `Difficulty distribution — easy ${request.difficultySplit.easy}%, ` +
      `medium ${request.difficultySplit.medium}%, hard ${request.difficultySplit.hard}%`,
    `Target topics (use these exact topicId values): ${[...request.topicIds]
      .sort()
      .join(", ")}`,
    request.guidance.length > 0 ? `Style guidance: ${request.guidance}` : "",
    "",
    "Every question must be new — not a duplicate or paraphrase of any exemplar.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** Repair retry (10 §5): exact violation list appended AFTER the constraints. */
export function appendRepairInstructions(
  userText: string,
  violations: readonly string[],
): string {
  return [
    userText,
    "",
    "## Correction required",
    "Your previous output violated these constraints:",
    ...violations.map((violation) => `- ${violation}`),
    "Return corrected JSON only.",
  ].join("\n");
}
