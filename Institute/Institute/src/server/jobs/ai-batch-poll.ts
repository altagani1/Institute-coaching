import "server-only";

import { z } from "zod";

import { AppError } from "@/lib/errors";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
  JOB_ACTOR_ID,
} from "@/server/jobs/job-runs";
import { childLogger } from "@/server/logger";
import { getAnthropic } from "@/server/services/ai/client";
import { validateSelectOutput } from "@/server/services/ai/paper-select";
import type { AiCandidate } from "@/server/services/ai/ports";
import { computeCostUsdMicros } from "@/server/services/ai/pricing";
import { PaperSelectOutputSchema } from "@/server/services/ai/schemas";
import { createAiStore } from "@/server/services/ai/store";
import { stemPreview } from "@/server/services/question-bank/sanitize";

import {
  AiGenerationRequestSchema,
  type AiSelectRequest,
} from "@/features/question-bank/schemas";

import type Anthropic from "@anthropic-ai/sdk";

/**
 * `ai-batch-poll` (10 §7): QStash **delayed message** work — retrieve the
 * Message Batch; while it's still processing return 503 so QStash's
 * per-message retries re-deliver; on `ended`, ingest `batches.results`,
 * validate each entry with the §5 ladder, and persist draft papers.
 * `job_runs(batch_id)` guards double ingestion.
 */

export const AI_BATCH_POLL_JOB_KEY = "ai-batch-poll";

export const AiBatchPollBodySchema = z.object({
  instituteId: z.uuid(),
  batchId: z.string().min(1),
});
export type AiBatchPollBody = z.infer<typeof AiBatchPollBodySchema>;

function jobTenantContext(
  instituteId: string,
  requestId: string,
): TenantContext {
  return { instituteId, userId: JOB_ACTOR_ID, role: "admin", requestId };
}

function extractJson(message: Anthropic.Message): unknown {
  const text = message.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export interface AiBatchPollStats {
  status: "ingested" | "skipped" | "not_configured";
  succeeded: number;
  failed: number;
}

export async function pollAiBatch(
  body: AiBatchPollBody,
  requestId: string,
): Promise<AiBatchPollStats> {
  const log = childLogger({ requestId, instituteId: body.instituteId });
  const client = getAnthropic();
  if (client === null) {
    return { status: "not_configured", succeeded: 0, failed: 0 };
  }

  const batch = await client.messages.batches.retrieve(body.batchId);
  if (batch.processing_status !== "ended") {
    // Non-2xx → QStash redelivers with backoff ("re-enqueued until the
    // batch ends" — 10 §7).
    throw new AppError(
      "QBK_AI_BATCH_PENDING",
      `Batch ${body.batchId} is still ${batch.processing_status}.`,
      503,
    );
  }

  const platformCtx = jobPlatformContext(requestId);
  const { runId } = await claimJobRun(
    platformCtx,
    AI_BATCH_POLL_JOB_KEY,
    body.instituteId,
    body.batchId,
  );
  if (runId === null) return { status: "skipped", succeeded: 0, failed: 0 };

  const ctx = jobTenantContext(body.instituteId, requestId);
  const store = createAiStore(ctx);
  const quota = await store.loadQuota(new Date());
  const stats: AiBatchPollStats = { status: "ingested", succeeded: 0, failed: 0 };

  try {
    for await (const entry of await client.messages.batches.results(
      body.batchId,
    )) {
      const generationId = entry.custom_id;
      const generation = await withTenantTransaction(ctx, (tx) =>
        tx.aiGeneration.findFirst({
          where: { id: generationId },
          select: {
            id: true,
            constraints: true,
            candidateQuestionIds: true,
            model: true,
          },
        }),
      );
      if (generation === null) continue;

      const request = AiGenerationRequestSchema.parse(
        generation.constraints,
      ) as AiSelectRequest;

      if (entry.result.type !== "succeeded") {
        stats.failed += 1;
        await store.completeGeneration({
          generationId,
          status: "failed",
          errorCode:
            entry.result.type === "expired"
              ? "QBK_AI_BATCH_EXPIRED"
              : "QBK_AI_UNAVAILABLE",
          period: quota.period,
        });
        continue;
      }

      const message = entry.result.message;
      const usage = {
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
      };
      const cost = computeCostUsdMicros(generation.model, usage, {
        batch: true,
      });

      // Rung 2 needs the candidate shapes — reload the exact catalog rows
      // recorded on the generation (reproducibility — 10 §6).
      const candidates: AiCandidate[] = await withTenantTransaction(
        ctx,
        async (tx) => {
          const rows = await tx.question.findMany({
            where: { id: { in: generation.candidateQuestionIds } },
            select: {
              id: true,
              questionType: true,
              difficulty: true,
              topicId: true,
              defaultMarks: true,
              body: true,
              usageCount: true,
            },
          });
          return rows.map((row) => ({
            id: row.id,
            questionType: row.questionType,
            difficulty: row.difficulty,
            topicId: row.topicId,
            topicName: null,
            defaultMarks: row.defaultMarks,
            stemPreview: stemPreview(row.body, 90),
            usageCount: row.usageCount,
          }));
        },
      );

      const parsed = PaperSelectOutputSchema.safeParse(extractJson(message));
      const violations = parsed.success
        ? validateSelectOutput(parsed.data, request, candidates)
        : ["the output did not match the required JSON schema."];
      if (!parsed.success || violations.length > 0) {
        stats.failed += 1;
        await store.completeGeneration({
          generationId,
          status: "failed",
          errorCode: "QBK_AI_OUTPUT_INVALID",
          result: { violations },
          usage,
          costUsdMicros: cost,
          period: quota.period,
        });
        continue;
      }

      const { paperId } = await store.createAiPaper({
        generationId,
        model: generation.model,
        title: request.title,
        durationMinutes: request.durationMinutes,
        subjectId: request.subjectId,
        classId: request.classId,
        sections: parsed.data.sections.map((section) => ({
          label: section.title,
          questions: [...section.questions]
            .sort((a, b) => a.order - b.order)
            .map((line) => ({ questionId: line.questionId, marks: line.marks })),
        })),
      });
      stats.succeeded += 1;
      await store.completeGeneration({
        generationId,
        status: "succeeded",
        result: { paperId, coverageNotes: parsed.data.coverageNotes },
        usage,
        costUsdMicros: cost,
        period: quota.period,
      });
    }

    await finishJobRun(platformCtx, runId, {
      status: "succeeded",
      stats: { succeeded: stats.succeeded, failed: stats.failed },
    });
    return stats;
  } catch (error) {
    log.error({ err: error }, "ai-batch-poll ingestion failed");
    await finishJobRun(platformCtx, runId, {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
