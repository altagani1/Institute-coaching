import "server-only";

import { newId } from "@/lib/ids";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  mintSeed,
  solveOrThrow,
  type PoolQuestion,
  type SolvedSection,
} from "@/server/services/question-bank/paper-generator";
import {
  assertSubjectInScope,
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

import {
  BlueprintInputSchema,
  type BlueprintInput,
} from "@/features/question-bank/schemas";

/**
 * `generateRandomPaper` (08 §4.2, 03 §10.2): blueprint → deterministic
 * solver → DRAFT paper opened in the builder for review. The blueprint and
 * seed land in `generation_meta` for reproducibility; recency exclusion
 * rides `questions.last_used_at` (default 180 days).
 */

export async function loadEligiblePool(
  tx: TenantTransaction,
  args: { subjectId: string; excludeUsedWithinDays: number; now?: Date },
): Promise<PoolQuestion[]> {
  const now = args.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - args.excludeUsedWithinDays * 24 * 60 * 60 * 1000,
  );
  const rows = await tx.question.findMany({
    where: {
      subjectId: args.subjectId,
      deletedAt: null,
      ...(args.excludeUsedWithinDays > 0
        ? { OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: cutoff } }] }
        : {}),
    },
    select: {
      id: true,
      questionType: true,
      difficulty: true,
      topicId: true,
      usageCount: true,
    },
    orderBy: { id: "asc" },
  });
  return rows;
}

/** Persist a solved blueprint as a draft paper (shared with the AI fallback). */
export async function persistGeneratedPaper(
  tx: TenantTransaction,
  ctx: TenantContext,
  args: {
    input: Pick<
      BlueprintInput,
      "subjectId" | "classId" | "title" | "durationMinutes"
    >;
    sections: SolvedSection[];
    seed: number;
    generation: "random" | "ai";
    meta: Record<string, unknown>;
  },
): Promise<{ paperId: string; totalMarks: number }> {
  const paperId = newId();
  const totalMarks = args.sections.reduce(
    (sum, section) => sum + section.marksEach * section.questionIds.length,
    0,
  );
  await tx.paper.create({
    data: {
      id: paperId,
      instituteId: ctx.instituteId,
      subjectId: args.input.subjectId,
      classId: args.input.classId,
      title: args.input.title,
      generation: args.generation,
      generationMeta: JSON.parse(
        JSON.stringify({ ...args.meta, seed: args.seed }),
      ) as Record<string, unknown>,
      totalMarks,
      durationMinutes: args.input.durationMinutes,
      status: "draft",
      createdBy: ctx.userId,
      updatedBy: ctx.userId,
    },
  });

  let sortOrder = 0;
  const lines = args.sections.flatMap((section) =>
    section.questionIds.map((questionId) => {
      sortOrder += 1;
      return {
        id: newId(),
        instituteId: ctx.instituteId,
        paperId,
        questionId,
        sectionLabel: section.label,
        sortOrder,
        marksOverride: section.marksEach,
        createdBy: ctx.userId,
        updatedBy: ctx.userId,
      };
    }),
  );
  if (lines.length > 0) {
    await tx.paperQuestion.createMany({ data: lines });
  }
  return { paperId, totalMarks };
}

export async function generateRandomPaper(
  ctx: TenantContext,
  input: BlueprintInput,
): Promise<{ paperId: string; totalMarks: number; seed: number }> {
  requireQuestionBankPermission(ctx, "question-bank:create");
  const parsed = BlueprintInputSchema.parse(input);
  const seed = parsed.seed ?? mintSeed();

  return withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, parsed.subjectId);

    const pool = await loadEligiblePool(tx, {
      subjectId: parsed.subjectId,
      excludeUsedWithinDays: parsed.excludeUsedWithinDays,
    });
    const solved = solveOrThrow(pool, parsed, seed);

    const { paperId, totalMarks } = await persistGeneratedPaper(tx, ctx, {
      input: parsed,
      sections: solved.sections,
      seed,
      generation: "random",
      meta: { blueprint: parsed },
    });
    await writeAudit(tx, ctx, {
      action: "question-bank.paper.generated",
      entityType: "paper",
      entityId: paperId,
      after: { generation: "random", seed, totalMarks },
    });
    return { paperId, totalMarks, seed };
  });
}
