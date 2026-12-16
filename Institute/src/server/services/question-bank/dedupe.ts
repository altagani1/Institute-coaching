import "server-only";

import type { TenantTransaction } from "@/server/db/rls";

/**
 * Trigram near-duplicate lookup over `questions.stem_normalized` (08 §4.1,
 * 10 §5 rung 4). Uses the `%` operator so `idx_questions_stem_normalized_trgm`
 * (GIN, `gin_trgm_ops`) carries the search; the transaction-local
 * `pg_trgm.similarity_threshold` GUC scopes the cut-off to this query.
 *
 * Chosen over embeddings/pgvector per 10 §5: zero extra infrastructure,
 * deterministic, good enough for stem-level near-duplicates.
 */

export interface SimilarQuestionHit {
  id: string;
  body: string;
  similarity: number;
}

/** Flag band floor — hits below this are not duplicates (10 §5). */
export const SIMILARITY_FLAG_THRESHOLD = 0.55;
/** Auto-reject ceiling for AI drafts (10 §5). */
export const SIMILARITY_REJECT_THRESHOLD = 0.85;

export async function findMostSimilarQuestion(
  tx: TenantTransaction,
  args: {
    subjectId: string;
    stemNormalized: string;
    excludeId?: string;
    threshold?: number;
  },
): Promise<SimilarQuestionHit | null> {
  const threshold = args.threshold ?? SIMILARITY_FLAG_THRESHOLD;
  if (args.stemNormalized.length === 0) return null;

  await tx.$queryRaw`
    SELECT set_config('pg_trgm.similarity_threshold', ${String(threshold)}, true)`;
  const rows = await tx.$queryRaw<
    { id: string; body: string; sim: number }[]
  >`
    SELECT id, body, similarity(stem_normalized, ${args.stemNormalized}) AS sim
      FROM questions
     WHERE subject_id = ${args.subjectId}::uuid
       AND deleted_at IS NULL
       AND stem_normalized % ${args.stemNormalized}
       AND id <> ${args.excludeId ?? "00000000-0000-0000-0000-000000000000"}::uuid
     ORDER BY sim DESC, id
     LIMIT 1`;

  const hit = rows[0];
  if (hit === undefined) return null;
  return { id: hit.id, body: hit.body, similarity: Number(hit.sim) };
}
