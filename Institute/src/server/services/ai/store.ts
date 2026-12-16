import "server-only";

import type { Prisma } from "@prisma/client";

import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { localClock, monthKeyToPeriod } from "@/server/jobs/gate";
import { writeAudit } from "@/server/services/audit/write-audit";
import type {
  AiCandidate,
  AiExemplar,
  AiStore,
  AiTopicInfo,
  DraftInsert,
  GenerationCompletion,
  GenerationSeed,
  QuotaState,
  SelectPaperInsert,
} from "@/server/services/ai/ports";
import { selectRequestToBlueprint } from "@/server/services/ai/fallback";
import { findMostSimilarQuestion } from "@/server/services/question-bank/dedupe";
import {
  loadEligiblePool,
  persistGeneratedPaper,
} from "@/server/services/question-bank/generate";
import {
  mintSeed,
  solveOrThrow,
} from "@/server/services/question-bank/paper-generator";
import { stemPreview } from "@/server/services/question-bank/sanitize";

import type {
  AiSelectRequest,
  QuestionTypeValue,
} from "@/features/question-bank/schemas";

/**
 * The real `AiStore` (10 §6/§9): Prisma under RLS, audit rows in the SAME
 * transaction as every generation write (`ai_generations` + `audit_logs`,
 * one tx), and `ai_usage_monthly` accounting inside the completion
 * transaction. The orchestrators never see Prisma — this is the seam that
 * keeps the validation ladder unit-testable.
 */

const DEFAULT_GENERATION_LIMIT = 300;
const DEFAULT_COST_CEILING_USD_MICROS = 25_000_000n;

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function periodToDate(period: string): Date {
  return new Date(`${period}T00:00:00.000Z`);
}

export function createAiStore(ctx: TenantContext): AiStore {
  return {
    async loadQuota(now: Date): Promise<QuotaState> {
      return withTenantTransaction(ctx, async (tx) => {
        const settings = await tx.instituteSettings.findFirst({
          select: {
            timezone: true,
            aiEnabled: true,
            aiSelectModel: true,
            aiMonthlyGenerationLimit: true,
            aiMonthlyCostCeilingUsdMicros: true,
          },
        });
        const timezone = settings?.timezone ?? "Asia/Karachi";
        const period = monthKeyToPeriod(localClock(now, timezone).monthKey);
        const usage = await tx.aiUsageMonthly.findFirst({
          where: { month: periodToDate(period) },
          select: { generations: true, costUsdMicros: true },
        });
        return {
          enabled: settings?.aiEnabled ?? true,
          timezone,
          period,
          generationsUsed: usage?.generations ?? 0,
          generationLimit:
            settings?.aiMonthlyGenerationLimit ?? DEFAULT_GENERATION_LIMIT,
          costUsedUsdMicros: usage?.costUsdMicros ?? 0n,
          costCeilingUsdMicros:
            settings?.aiMonthlyCostCeilingUsdMicros ??
            DEFAULT_COST_CEILING_USD_MICROS,
          selectModel: settings?.aiSelectModel ?? null,
        };
      });
    },

    async loadTopics(
      subjectId: string,
      classId: string,
      topicIds: string[],
    ): Promise<AiTopicInfo[]> {
      return withTenantTransaction(ctx, async (tx) => {
        const rows = await tx.topic.findMany({
          where: {
            subjectId,
            deletedAt: null,
            OR: [{ classId }, { classId: null }],
            ...(topicIds.length > 0 ? { id: { in: topicIds } } : {}),
          },
          select: { id: true, name: true, classId: true },
          orderBy: { id: "asc" },
        });
        return rows;
      });
    },

    async loadExemplars(
      subjectId: string,
      topicIds: string[],
      limitPerTopic: number,
    ): Promise<AiExemplar[]> {
      return withTenantTransaction(ctx, async (tx) => {
        const rows = await tx.question.findMany({
          where: {
            subjectId,
            deletedAt: null,
            ...(topicIds.length > 0 ? { topicId: { in: topicIds } } : {}),
          },
          select: {
            topicId: true,
            questionType: true,
            body: true,
            usageCount: true,
          },
          orderBy: [{ usageCount: "desc" }, { id: "asc" }],
          take: Math.max(limitPerTopic * Math.max(topicIds.length, 1) * 2, 30),
        });
        const perTopic = new Map<string, number>();
        const exemplars: AiExemplar[] = [];
        for (const row of rows) {
          const key = row.topicId ?? "general";
          const taken = perTopic.get(key) ?? 0;
          if (taken >= limitPerTopic) continue;
          perTopic.set(key, taken + 1);
          exemplars.push({
            topicId: row.topicId,
            questionType: row.questionType,
            stem: stemPreview(row.body, 240),
          });
        }
        return exemplars;
      });
    },

    async loadCandidates(args: {
      subjectId: string;
      classId: string;
      topicIds: string[];
      neededPerType: Partial<Record<QuestionTypeValue, number>>;
    }): Promise<AiCandidate[]> {
      return withTenantTransaction(ctx, async (tx) => {
        const types = (
          Object.entries(args.neededPerType) as [QuestionTypeValue, number][]
        )
          .filter(([, count]) => count > 0)
          .map(([type]) => type);
        const rows = await tx.question.findMany({
          where: {
            subjectId: args.subjectId,
            deletedAt: null,
            ...(types.length > 0 ? { questionType: { in: types } } : {}),
            ...(args.topicIds.length > 0
              ? { topicId: { in: args.topicIds } }
              : {}),
          },
          select: {
            id: true,
            questionType: true,
            difficulty: true,
            topicId: true,
            defaultMarks: true,
            body: true,
            usageCount: true,
            topic: { select: { name: true } },
          },
          // "Not used in the last N papers" preference (10 §3.1): least
          // recently used first, then least often used — deterministic.
          orderBy: [
            { lastUsedAt: { sort: "asc", nulls: "first" } },
            { usageCount: "asc" },
            { id: "asc" },
          ],
          take: 2_000,
        });
        return rows.map((row) => ({
          id: row.id,
          questionType: row.questionType,
          difficulty: row.difficulty,
          topicId: row.topicId,
          topicName: row.topic?.name ?? null,
          defaultMarks: row.defaultMarks,
          stemPreview: stemPreview(row.body, 90),
          usageCount: row.usageCount,
        }));
      });
    },

    async findSimilar(subjectId: string, stemNormalized: string) {
      return withTenantTransaction(ctx, async (tx) => {
        const hit = await findMostSimilarQuestion(tx, {
          subjectId,
          stemNormalized,
        });
        return hit === null
          ? null
          : { id: hit.id, similarity: hit.similarity };
      });
    },

    async createGeneration(seed: GenerationSeed): Promise<void> {
      await withTenantTransaction(ctx, async (tx) => {
        await tx.aiGeneration.create({
          data: {
            id: seed.id,
            instituteId: ctx.instituteId,
            requestedBy: ctx.userId,
            mode: seed.mode,
            channel: seed.channel,
            model: seed.model,
            status: "running",
            subjectId: seed.subjectId,
            classId: seed.classId,
            testSessionId: seed.testSessionId,
            constraints: toJson(seed.constraints),
            candidateQuestionIds: seed.candidateQuestionIds,
            promptVersion: seed.promptVersion,
            createdBy: ctx.userId,
            updatedBy: ctx.userId,
          },
        });
      });
    },

    async completeGeneration(c: GenerationCompletion): Promise<void> {
      await withTenantTransaction(ctx, async (tx) => {
        await tx.aiGeneration.updateMany({
          where: { id: c.generationId },
          data: {
            status: c.status,
            result: c.result === undefined ? undefined : toJson(c.result),
            errorCode: c.errorCode ?? null,
            ...(c.model !== undefined ? { model: c.model } : {}),
            ...(c.usage !== undefined
              ? {
                  inputTokens: c.usage.inputTokens,
                  outputTokens: c.usage.outputTokens,
                  cacheReadTokens: c.usage.cacheReadTokens,
                  cacheWriteTokens: c.usage.cacheWriteTokens,
                }
              : {}),
            ...(c.costUsdMicros !== undefined
              ? { costUsdMicros: c.costUsdMicros }
              : {}),
            updatedBy: ctx.userId,
          },
        });
        // Usage accounting inside the SAME transaction (10 §8): every real
        // model call counts, succeeded or not.
        if (c.usage !== undefined) {
          const month = periodToDate(c.period);
          await tx.aiUsageMonthly.upsert({
            where: {
              instituteId_month: { instituteId: ctx.instituteId, month },
            },
            create: {
              instituteId: ctx.instituteId,
              month,
              generations: 1,
              inputTokens: BigInt(c.usage.inputTokens),
              outputTokens: BigInt(c.usage.outputTokens),
              costUsdMicros: c.costUsdMicros ?? 0n,
            },
            update: {
              generations: { increment: 1 },
              inputTokens: { increment: BigInt(c.usage.inputTokens) },
              outputTokens: { increment: BigInt(c.usage.outputTokens) },
              costUsdMicros: { increment: c.costUsdMicros ?? 0n },
            },
          });
        }
        await writeAudit(tx, ctx, {
          action: "question-bank.paper.ai_generated",
          entityType: "ai_generation",
          entityId: c.generationId,
          after: {
            status: c.status,
            errorCode: c.errorCode ?? null,
            costUsdMicros: (c.costUsdMicros ?? 0n).toString(),
          },
        });
      });
    },

    async insertDrafts(
      generationId: string,
      drafts: DraftInsert[],
    ): Promise<string[]> {
      return withTenantTransaction(ctx, async (tx) => {
        const ids: string[] = [];
        for (const draft of drafts) {
          const id = newId();
          ids.push(id);
          await tx.aiQuestionDraft.create({
            data: {
              id,
              instituteId: ctx.instituteId,
              generationId,
              subjectId: draft.subjectId,
              topicId: draft.topicId,
              questionType: draft.questionType,
              difficulty: draft.difficulty,
              marksSuggested: draft.marksSuggested,
              stem: draft.stem,
              options: draft.options === null ? undefined : draft.options,
              answerKey: draft.answerKey,
              status: draft.status,
              similarQuestionId: draft.similarQuestionId,
              similarity: draft.similarity,
              reviewNote: draft.reviewNote,
              createdBy: ctx.userId,
              updatedBy: ctx.userId,
            },
          });
        }
        await writeAudit(tx, ctx, {
          action: "question-bank.question_draft.created",
          entityType: "ai_generation",
          entityId: generationId,
          after: {
            drafts: drafts.length,
            autoRejected: drafts.filter((d) => d.status === "rejected").length,
          },
        });
        return ids;
      });
    },

    async createAiPaper(insert: SelectPaperInsert): Promise<{ paperId: string }> {
      return withTenantTransaction(ctx, async (tx) => {
        const paperId = newId();
        const totalMarks = insert.sections.reduce(
          (sum, section) =>
            sum +
            section.questions.reduce((s, line) => s + line.marks, 0),
          0,
        );
        await tx.paper.create({
          data: {
            id: paperId,
            instituteId: ctx.instituteId,
            subjectId: insert.subjectId,
            classId: insert.classId,
            title: insert.title,
            generation: "ai",
            generationMeta: toJson({
              generationId: insert.generationId,
              model: insert.model,
            }),
            totalMarks,
            durationMinutes: insert.durationMinutes,
            status: "draft",
            createdBy: ctx.userId,
            updatedBy: ctx.userId,
          },
        });
        let sortOrder = 0;
        for (const section of insert.sections) {
          for (const line of section.questions) {
            sortOrder += 1;
            await tx.paperQuestion.create({
              data: {
                id: newId(),
                instituteId: ctx.instituteId,
                paperId,
                questionId: line.questionId,
                sectionLabel: section.label,
                sortOrder,
                marksOverride: line.marks,
                createdBy: ctx.userId,
                updatedBy: ctx.userId,
              },
            });
          }
        }
        await writeAudit(tx, ctx, {
          action: "question-bank.paper.created",
          entityType: "paper",
          entityId: paperId,
          after: { generation: "ai", generationId: insert.generationId },
        });
        return { paperId };
      });
    },

    async generateFallbackPaper(
      request: AiSelectRequest,
      generationId: string,
    ): Promise<{ paperId: string }> {
      const blueprint = selectRequestToBlueprint(request);
      const seed = mintSeed();
      return withTenantTransaction(ctx, async (tx) => {
        const pool = await loadEligiblePool(tx, {
          subjectId: blueprint.subjectId,
          excludeUsedWithinDays: blueprint.excludeUsedWithinDays,
        });
        const solved = solveOrThrow(pool, blueprint, seed);
        const { paperId } = await persistGeneratedPaper(tx, ctx, {
          input: blueprint,
          sections: solved.sections,
          seed,
          generation: "random",
          meta: { generator: "random_fallback", generationId },
        });
        await writeAudit(tx, ctx, {
          action: "question-bank.paper.generated",
          entityType: "paper",
          entityId: paperId,
          after: { generator: "random_fallback", generationId, seed },
        });
        return { paperId };
      });
    },
  };
}
