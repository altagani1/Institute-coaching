import {
  QUESTION_TYPE_LABELS,
  type AiSelectRequest,
  type BlueprintInput,
  type BlueprintSection,
  type QuestionTypeValue,
} from "@/features/question-bank/schemas";

/**
 * Fallback bridge (10 §5): maps a SELECT-mode constraints object onto the
 * doc-08 random generator's blueprint so an Anthropic incident degrades to
 * "papers without AI". The resulting paper is tagged
 * `generator: 'random_fallback'` in `generation_meta` (visible badge in the
 * builder). Pure mapping — unit-testable; the store invokes the generator.
 */

/** Relative marks weight per type (board convention; fallback only). */
const TYPE_WEIGHT: Record<QuestionTypeValue, number> = {
  mcq: 1,
  true_false: 1,
  short: 3,
  long: 6,
};

const SECTION_ORDER: QuestionTypeValue[] = ["mcq", "true_false", "short", "long"];
const SECTION_PREFIX = ["A", "B", "C", "D"];

/** Largest-remainder split of `count` by the difficulty percentages. */
export function splitByDifficulty(
  count: number,
  split: { easy: number; medium: number; hard: number },
): { easy: number; medium: number; hard: number } {
  const raw = [
    ["easy", (count * split.easy) / 100] as const,
    ["medium", (count * split.medium) / 100] as const,
    ["hard", (count * split.hard) / 100] as const,
  ];
  const floors = raw.map(([key, value]) => ({
    key,
    floor: Math.floor(value),
    remainder: value - Math.floor(value),
  }));
  let remaining = count - floors.reduce((sum, f) => sum + f.floor, 0);
  const sorted = [...floors].sort((a, b) => b.remainder - a.remainder);
  for (const entry of sorted) {
    if (remaining === 0) break;
    entry.floor += 1;
    remaining -= 1;
  }
  const result = { easy: 0, medium: 0, hard: 0 };
  for (const entry of floors) result[entry.key] = entry.floor;
  return result;
}

export function selectRequestToBlueprint(
  request: AiSelectRequest,
): BlueprintInput {
  const activeTypes = SECTION_ORDER.filter(
    (type) => request.counts[type] > 0,
  );
  const weightSum = activeTypes.reduce(
    (sum, type) => sum + request.counts[type] * TYPE_WEIGHT[type],
    0,
  );

  const sections: BlueprintSection[] = activeTypes.map((type, index) => {
    const count = request.counts[type];
    const marksEach = Math.max(
      1,
      Math.round((request.totalMarks * TYPE_WEIGHT[type]) / weightSum),
    );
    return {
      label: `Section ${SECTION_PREFIX[index] ?? String(index + 1)} — ${QUESTION_TYPE_LABELS[type]}`,
      questionType: type,
      count,
      marksEach,
      difficultyMix: splitByDifficulty(count, request.difficultySplit),
      topicQuotas: [],
    };
  });

  return {
    subjectId: request.subjectId,
    classId: request.classId,
    title: request.title,
    durationMinutes: request.durationMinutes,
    sections,
    excludeUsedWithinDays: 180,
  };
}
