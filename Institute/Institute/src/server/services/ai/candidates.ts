import type { AiCandidate } from "@/server/services/ai/ports";

import type { QuestionTypeValue } from "@/features/question-bank/schemas";

/**
 * Candidate pre-selection budgeting (10 §3.1): SQL loads the eligible rows
 * (least-recently-used first — `last_used_at` NULLS FIRST, then usage
 * count); this pure module enforces the context-window budget — up to
 * {@link PER_TYPE_MULTIPLIER}× the needed count per type, capped at
 * {@link MAX_CANDIDATES} total. Deterministic: input order is preserved.
 */

export const PER_TYPE_MULTIPLIER = 5;
export const MAX_CANDIDATES = 400;

export function budgetCandidates(
  all: readonly AiCandidate[],
  neededPerType: Partial<Record<QuestionTypeValue, number>>,
): AiCandidate[] {
  const takenPerType = new Map<QuestionTypeValue, number>();
  const selected: AiCandidate[] = [];
  for (const candidate of all) {
    if (selected.length >= MAX_CANDIDATES) break;
    const needed = neededPerType[candidate.questionType] ?? 0;
    if (needed === 0) continue;
    const budget = needed * PER_TYPE_MULTIPLIER;
    const taken = takenPerType.get(candidate.questionType) ?? 0;
    if (taken >= budget) continue;
    takenPerType.set(candidate.questionType, taken + 1);
    selected.push(candidate);
  }
  return selected;
}
