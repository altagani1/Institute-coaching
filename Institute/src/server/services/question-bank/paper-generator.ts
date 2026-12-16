import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  mulberry32,
  weightedSampleWithoutReplacement,
} from "@/lib/rng";

import type {
  BlueprintInput,
  BlueprintSection,
  DifficultyValue,
  PoolShortfall,
  QuestionTypeValue,
} from "@/features/question-bank/schemas";

/**
 * Random paper generation — the deterministic constraint solver (08 §4.2):
 * **feasibility-checked stratified random sampling with bounded
 * backtracking**.
 *
 * 1. Partition the eligible pool into (type × difficulty) buckets; fail fast
 *    with per-bucket shortfalls when any bucket cannot cover its need
 *    (`QBK_POOL_INSUFFICIENT` diagnostics).
 * 2. Sample without replacement using a seeded PRNG (`mulberry32`), weighting
 *    inversely by prior use — least-recently/least-often-used preferred.
 * 3. Repair topic-quota violations by swapping within the same
 *    (type, difficulty) bucket.
 * 4. Backtrack up to {@link MAX_ATTEMPTS} whole re-draws (derived seeds),
 *    else report the binding constraint.
 *
 * Rejected: ILP/CP solver dependency — this constraint set is trivially
 * satisfiable by stratified sampling at real bank sizes (08 §4.2).
 *
 * Pure module (no `server-only`): the solver core is unit/property tested;
 * the service wrapper below is the only DB-touching part and lives in
 * `generate.ts`.
 */

export const MAX_ATTEMPTS = 50;

export interface PoolQuestion {
  id: string;
  questionType: QuestionTypeValue;
  difficulty: DifficultyValue;
  topicId: string | null;
  usageCount: number;
}

export interface SolvedSection {
  label: string;
  marksEach: number;
  questionIds: string[];
}

export type SolveResult =
  | { ok: true; seed: number; sections: SolvedSection[] }
  | {
      ok: false;
      code: "QBK_POOL_INSUFFICIENT";
      shortfalls: PoolShortfall[];
    }
  | {
      ok: false;
      code: "QBK_QUOTAS_UNSATISFIABLE";
      message: string;
    };

type Blueprint = Pick<BlueprintInput, "sections"> & { seed?: number };

const DIFFICULTY_KEYS = ["easy", "medium", "hard"] as const;

function bucketKey(type: QuestionTypeValue, difficulty: DifficultyValue): string {
  return `${type}:${difficulty}`;
}

/** Inverse-usage weight — least-used questions dominate the draw. */
function usageWeight(question: PoolQuestion): number {
  return 1 / (1 + question.usageCount);
}

/** Feasibility check across ALL sections (buckets are shared). */
function findShortfalls(
  pool: readonly PoolQuestion[],
  sections: readonly BlueprintSection[],
): PoolShortfall[] {
  const available = new Map<string, number>();
  for (const question of pool) {
    const key = bucketKey(question.questionType, question.difficulty);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  const needed = new Map<string, number>();
  for (const section of sections) {
    for (const difficulty of DIFFICULTY_KEYS) {
      const need = section.difficultyMix[difficulty];
      if (need === 0) continue;
      const key = bucketKey(section.questionType, difficulty);
      needed.set(key, (needed.get(key) ?? 0) + need);
    }
  }

  const shortfalls: PoolShortfall[] = [];
  for (const section of sections) {
    for (const difficulty of DIFFICULTY_KEYS) {
      const need = section.difficultyMix[difficulty];
      if (need === 0) continue;
      const key = bucketKey(section.questionType, difficulty);
      const have = available.get(key) ?? 0;
      const wantTotal = needed.get(key) ?? 0;
      if (have < wantTotal) {
        shortfalls.push({
          section: section.label,
          questionType: section.questionType,
          difficulty,
          needed: need,
          available: have,
        });
      }
    }
  }
  return shortfalls;
}

interface Pick_ {
  question: PoolQuestion;
  difficulty: DifficultyValue;
}

/** One full draw for one section; returns null on quota failure. */
function drawSection(
  section: BlueprintSection,
  bucketByKey: ReadonlyMap<string, PoolQuestion[]>,
  taken: Set<string>,
  rng: () => number,
): string[] | null {
  const picks: Pick_[] = [];
  for (const difficulty of DIFFICULTY_KEYS) {
    const need = section.difficultyMix[difficulty];
    if (need === 0) continue;
    const bucket = (
      bucketByKey.get(bucketKey(section.questionType, difficulty)) ?? []
    ).filter((question) => !taken.has(question.id));
    if (bucket.length < need) return null; // cross-section contention
    const drawn = weightedSampleWithoutReplacement(
      bucket,
      need,
      usageWeight,
      rng,
    );
    for (const question of drawn) picks.push({ question, difficulty });
  }

  if (!repairTopicQuotas(section, picks, bucketByKey, taken, rng)) return null;

  for (const pick of picks) taken.add(pick.question.id);
  return picks.map((pick) => pick.question.id);
}

/**
 * Step 3 — quota repair by swap: while some topic is under `min` or over
 * `max`, replace a pick from an over-represented (or unconstrained) topic
 * with an unpicked question of the needed topic in the SAME
 * (type, difficulty) bucket, preserving the difficulty mix.
 */
function repairTopicQuotas(
  section: BlueprintSection,
  picks: Pick_[],
  bucketByKey: ReadonlyMap<string, PoolQuestion[]>,
  taken: ReadonlySet<string>,
  rng: () => number,
): boolean {
  if (section.topicQuotas.length === 0) return true;

  const countFor = (topicId: string): number =>
    picks.filter((pick) => pick.question.topicId === topicId).length;

  for (let guard = 0; guard < 4 * section.count; guard += 1) {
    const under = section.topicQuotas.find(
      (quota) => countFor(quota.topicId) < quota.min,
    );
    const over = section.topicQuotas.find(
      (quota) => countFor(quota.topicId) > quota.max,
    );
    if (under === undefined && over === undefined) return true;

    // Prefer fixing an under-min by pulling its topic in; an over-max is
    // fixed by pushing its topic out — both are one swap.
    const wantTopic = under?.topicId ?? null;
    const evictTopic = over?.topicId ?? null;

    // Candidates to evict: over-topic picks first, else any pick whose topic
    // is not itself at/below its min.
    const evictable = picks.filter((pick) => {
      if (evictTopic !== null) return pick.question.topicId === evictTopic;
      const quota = section.topicQuotas.find(
        (q) => q.topicId === pick.question.topicId,
      );
      return quota === undefined || countFor(quota.topicId) > quota.min;
    });
    if (evictable.length === 0) return false;

    let swapped = false;
    for (const victim of evictable) {
      const bucket = (
        bucketByKey.get(
          bucketKey(section.questionType, victim.difficulty),
        ) ?? []
      ).filter(
        (question) =>
          !taken.has(question.id) &&
          !picks.some((pick) => pick.question.id === question.id) &&
          (wantTopic !== null
            ? question.topicId === wantTopic
            : question.topicId !== evictTopic),
      );
      if (bucket.length === 0) continue;
      const replacement =
        bucket[Math.floor(rng() * bucket.length)] ?? bucket[0]!;
      const index = picks.indexOf(victim);
      picks[index] = { question: replacement, difficulty: victim.difficulty };
      swapped = true;
      break;
    }
    if (!swapped) return false;
  }
  return false;
}

/** The deterministic solver: same pool + blueprint + seed ⇒ same output. */
export function solveBlueprint(
  pool: readonly PoolQuestion[],
  blueprint: Blueprint,
  seed: number,
): SolveResult {
  const shortfalls = findShortfalls(pool, blueprint.sections);
  if (shortfalls.length > 0) {
    return { ok: false, code: "QBK_POOL_INSUFFICIENT", shortfalls };
  }

  // Deterministic base order regardless of caller's row order.
  const sorted = [...pool].sort((a, b) => a.id.localeCompare(b.id));
  const bucketByKey = new Map<string, PoolQuestion[]>();
  for (const question of sorted) {
    const key = bucketKey(question.questionType, question.difficulty);
    const bucket = bucketByKey.get(key) ?? [];
    bucket.push(question);
    bucketByKey.set(key, bucket);
  }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const rng = mulberry32((seed + attempt * 0x9e3779b9) >>> 0);
    const taken = new Set<string>();
    const sections: SolvedSection[] = [];
    let failed = false;
    for (const section of blueprint.sections) {
      const questionIds = drawSection(section, bucketByKey, taken, rng);
      if (questionIds === null) {
        failed = true;
        break;
      }
      sections.push({
        label: section.label,
        marksEach: section.marksEach,
        questionIds,
      });
    }
    if (!failed) return { ok: true, seed, sections };
  }

  return {
    ok: false,
    code: "QBK_QUOTAS_UNSATISFIABLE",
    message:
      "The topic quotas (or cross-section overlap) cannot be satisfied by " +
      `the eligible pool after ${MAX_ATTEMPTS} attempts — relax a quota or ` +
      "add questions.",
  };
}

/** Uniform error mapper the service + AI fallback share. */
export function solveOrThrow(
  pool: readonly PoolQuestion[],
  blueprint: Blueprint,
  seed: number,
): { seed: number; sections: SolvedSection[] } {
  const result = solveBlueprint(pool, blueprint, seed);
  if (result.ok) return result;
  if (result.code === "QBK_POOL_INSUFFICIENT") {
    throw new AppError(
      "QBK_POOL_INSUFFICIENT",
      "The bank cannot satisfy this blueprint — see the per-bucket shortfalls.",
      409,
      { details: { shortfalls: result.shortfalls } },
    );
  }
  throw new AppError("QBK_QUOTAS_UNSATISFIABLE", result.message, 409);
}

/** Mint a seed when the blueprint omitted one (recorded for re-runs). */
export function mintSeed(): number {
  // newId() is a UUIDv7 — its low bits are random; cheap and dependency-free.
  const hex = newId().replaceAll("-", "").slice(-8);
  return Number.parseInt(hex, 16) >>> 0;
}
