import "server-only";

import { Client as QstashClient } from "@upstash/qstash";

import { newId } from "@/lib/ids";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { localClock } from "@/server/jobs/gate";
import {
  claimJobRun,
  finishJobRun,
  jobPlatformContext,
  listActiveInstitutes,
  JOB_ACTOR_ID,
} from "@/server/jobs/job-runs";
import { childLogger } from "@/server/logger";
import { budgetCandidates } from "@/server/services/ai/candidates";
import { getAnthropic } from "@/server/services/ai/client";
import { SELECT_MAX_TOKENS } from "@/server/services/ai/models";
import { selectModelFor } from "@/server/services/ai/paper-select";
import {
  formatCandidateCatalog,
  formatSelectConstraints,
  formatSyllabusContext,
} from "@/server/services/ai/prompts/syllabus-format";
import {
  PROMPT_VERSION,
  SYSTEM_PROMPT,
} from "@/server/services/ai/prompts/system.v2";
import { PaperSelectOutputSchema } from "@/server/services/ai/schemas";
import { createAiStore } from "@/server/services/ai/store";

import type { AiSelectRequest } from "@/features/question-bank/schemas";

import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type Anthropic from "@anthropic-ai/sdk";

/**
 * `ai-monthly-batch` (10 §7/§8): before each monthly test cycle, build ONE
 * Message Batches submission per institute covering every active
 * (class, subject) pair — batch pricing is 50% of interactive. Hourly Vercel
 * Cron tick gated to institute-local 03:00 on/after day
 * {@link BATCH_DAY_OF_MONTH}; `job_runs('YYYY-MM')` makes re-ticks no-ops
 * (crons have no retries — the next gated tick re-attempts a failed month).
 *
 * ANTHROPIC_API_KEY absent ⇒ the run succeeds with
 * `{ status: 'not_configured' }` — the feature degrades cleanly (10 §7).
 * Result ingestion is the QStash-delayed `ai-batch-poll` job (15-minute
 * delay, re-enqueued via QStash retry until the batch ends).
 */

export const AI_MONTHLY_BATCH_JOB_KEY = "ai-monthly-batch";

/** Institute-local night before the month-end test cycle. */
export const BATCH_DAY_OF_MONTH = 25;
const BATCH_LOCAL_HOUR = 3;

/** The monthly-test template every (class, subject) pair is generated with. */
const MONTHLY_TEMPLATE = {
  counts: { mcq: 10, short: 5, long: 2 },
  totalMarks: 50,
  durationMinutes: 90,
  difficultySplit: { easy: 30, medium: 50, hard: 20 },
} as const;

export function batchGateOpen(clock: {
  hour: number;
  day: number;
}): boolean {
  return clock.hour === BATCH_LOCAL_HOUR && clock.day >= BATCH_DAY_OF_MONTH;
}

function jobTenantContext(
  instituteId: string,
  requestId: string,
): TenantContext {
  return { instituteId, userId: JOB_ACTOR_ID, role: "admin", requestId };
}

interface BatchEntrySeed {
  generationId: string;
  params: Anthropic.MessageCreateParamsNonStreaming;
}

export interface BatchInstituteResult {
  status: "not_configured" | "no_pairs" | "submitted" | "disabled";
  entries: number;
  batchId?: string;
}

/** One institute's submission (exported for tests/manual runs). */
export async function runAiMonthlyBatchForInstitute(
  instituteId: string,
  requestId: string,
  monthKey: string,
): Promise<BatchInstituteResult> {
  const log = childLogger({ requestId, instituteId });
  const client = getAnthropic();
  if (client === null) {
    // Clean degrade: submission requires the key; the run still succeeds so
    // the gate stops re-ticking this month.
    return { status: "not_configured", entries: 0 };
  }

  const ctx = jobTenantContext(instituteId, requestId);
  const store = createAiStore(ctx);
  const quota = await store.loadQuota(new Date());
  if (!quota.enabled) return { status: "disabled", entries: 0 };
  const model = selectModelFor(quota.selectModel);

  // Active (class, subject) pairs — the teacher-assignment matrix is the
  // closest thing to "has a monthly-test template" in the current schema.
  const pairs = await withTenantTransaction(ctx, async (tx) => {
    const rows = await tx.teacherAssignment.findMany({
      select: { classId: true, subjectId: true },
      distinct: ["classId", "subjectId"],
      orderBy: [{ classId: "asc" }, { subjectId: "asc" }],
    });
    return rows;
  });
  if (pairs.length === 0) return { status: "no_pairs", entries: 0 };

  const entries: BatchEntrySeed[] = [];
  for (const pair of pairs) {
    const request: AiSelectRequest = {
      mode: "select",
      subjectId: pair.subjectId,
      classId: pair.classId,
      testSessionId: null,
      title: `Monthly Test ${monthKey}`,
      ...MONTHLY_TEMPLATE,
      counts: { ...MONTHLY_TEMPLATE.counts, true_false: 0 },
      topicIds: [],
    };
    const topics = await store.loadTopics(pair.subjectId, pair.classId, []);
    const candidates = budgetCandidates(
      await store.loadCandidates({
        subjectId: pair.subjectId,
        classId: pair.classId,
        topicIds: [],
        neededPerType: request.counts,
      }),
      request.counts,
    );
    const requested = Object.values(request.counts).reduce((a, b) => a + b, 0);
    if (candidates.length < requested) continue; // bank too thin — skip pair

    const generationId = newId();
    await store.createGeneration({
      id: generationId,
      mode: "select",
      channel: "batch",
      model,
      subjectId: pair.subjectId,
      classId: pair.classId,
      testSessionId: null,
      constraints: request,
      candidateQuestionIds: candidates.map((candidate) => candidate.id),
      promptVersion: PROMPT_VERSION,
    });

    entries.push({
      generationId,
      params: {
        model,
        max_tokens: SELECT_MAX_TOKENS,
        thinking: { type: "adaptive" },
        system: [
          {
            type: "text",
            text: SYSTEM_PROMPT,
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
          {
            type: "text",
            text: formatSyllabusContext({ topics, exemplars: [] }),
            // Second breakpoint, 1h TTL — all papers for the same subject
            // share it inside the Batch (10 §4).
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
        messages: [
          {
            role: "user",
            content: `${formatCandidateCatalog(candidates)}\n\n${formatSelectConstraints(request)}`,
          },
        ],
        output_config: { format: zodOutputFormat(PaperSelectOutputSchema) },
      },
    });
  }
  if (entries.length === 0) return { status: "no_pairs", entries: 0 };

  const batch = await client.messages.batches.create({
    requests: entries.map((entry) => ({
      custom_id: entry.generationId,
      params: entry.params,
    })),
  });

  await withTenantTransaction(ctx, async (tx) => {
    for (const entry of entries) {
      await tx.aiGeneration.updateMany({
        where: { id: entry.generationId },
        data: {
          status: "queued",
          batchId: batch.id,
          batchCustomId: entry.generationId,
        },
      });
    }
  });

  await enqueueBatchPoll(instituteId, batch.id, log);
  return { status: "submitted", entries: entries.length, batchId: batch.id };
}

/** QStash delayed message (15 min) → POST /api/v1/jobs/ai-batch-poll (10 §7). */
async function enqueueBatchPoll(
  instituteId: string,
  batchId: string,
  log: ReturnType<typeof childLogger>,
): Promise<void> {
  const token = process.env.QSTASH_TOKEN;
  if (token === undefined || token === "") {
    log.warn(
      { batchId },
      "QSTASH_TOKEN unset — ai-batch-poll must be triggered manually for this batch",
    );
    return;
  }
  const client = new QstashClient({ token });
  await client.publishJSON({
    url: `${process.env.NEXT_PUBLIC_APP_URL ?? ""}/api/v1/jobs/ai-batch-poll`,
    body: { instituteId, batchId },
    delay: 900,
    deduplicationId: `ai-batch-poll:${batchId}`,
  });
}

export interface AiMonthlyBatchStats {
  gated: number;
  submitted: number;
  notConfigured: number;
  skipped: number;
  failed: number;
}

export async function runAiMonthlyBatch(options: {
  requestId: string;
  now?: Date;
}): Promise<AiMonthlyBatchStats> {
  const now = options.now ?? new Date();
  const platformCtx = jobPlatformContext(options.requestId);
  const log = childLogger({ requestId: options.requestId });
  const stats: AiMonthlyBatchStats = {
    gated: 0,
    submitted: 0,
    notConfigured: 0,
    skipped: 0,
    failed: 0,
  };

  const institutes = await listActiveInstitutes(platformCtx);
  for (const institute of institutes) {
    const clock = localClock(now, institute.timezone);
    if (!batchGateOpen(clock)) continue;
    stats.gated += 1;

    const { runId } = await claimJobRun(
      platformCtx,
      AI_MONTHLY_BATCH_JOB_KEY,
      institute.instituteId,
      clock.monthKey,
    );
    if (runId === null) {
      stats.skipped += 1;
      continue;
    }
    try {
      const result = await runAiMonthlyBatchForInstitute(
        institute.instituteId,
        options.requestId,
        clock.monthKey,
      );
      if (result.status === "submitted") stats.submitted += 1;
      if (result.status === "not_configured") stats.notConfigured += 1;
      await finishJobRun(platformCtx, runId, {
        status: "succeeded",
        stats: {
          status: result.status,
          entries: result.entries,
          batchId: result.batchId ?? null,
        },
      });
    } catch (error) {
      stats.failed += 1;
      log.error(
        { err: error, instituteId: institute.instituteId },
        "ai-monthly-batch failed",
      );
      await finishJobRun(platformCtx, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return stats;
}
