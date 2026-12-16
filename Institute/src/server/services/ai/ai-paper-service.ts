import "server-only";

import { notFoundError, toEnvelope } from "@/lib/errors";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  createSdkTransport,
  getAnthropic,
} from "@/server/services/ai/client";
import { getCircuitBreaker } from "@/server/services/ai/circuit-breaker";
import { runSelectGeneration } from "@/server/services/ai/paper-select";
import type { AiDeps } from "@/server/services/ai/ports";
import { runDraftGeneration } from "@/server/services/ai/question-draft";
import { createAiStore } from "@/server/services/ai/store";
import {
  assertSubjectInScope,
  requireQuestionBankPermission,
  resolveSubjectScope,
} from "@/server/services/question-bank/scope";

import {
  AiGenerationRequestSchema,
  type AiAvailabilityDto,
  type AiGenerationDto,
  type AiGenerationRequest,
  type AiProgressEvent,
} from "@/features/question-bank/schemas";

/**
 * `AiPaperService` (10 §1) — the server-only facade both AI Route Handlers
 * use. All Claude calls happen behind this boundary; the browser only ever
 * talks to our routes, which re-verify session + permission before touching
 * this service. `ANTHROPIC_API_KEY` absent ⇒ the feature degrades to a
 * disabled state with a setup hint — never a crash (10 §7).
 */

// Re-exported for Route Handlers: ADR-1 lets `server` import feature schemas
// ("one schema, two parses") but `app` must come through the service facade.
export { AiGenerationRequestSchema };

/** Disabled-state probe for the UI card (10 §7). */
export async function getAiAvailability(
  ctx: TenantContext,
): Promise<AiAvailabilityDto> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  const store = createAiStore(ctx);
  const quota = await store.loadQuota(new Date());
  if (getAnthropic() === null) {
    return {
      available: false,
      reason: "no_api_key",
      generationsUsed: quota.generationsUsed,
      generationLimit: quota.generationLimit,
    };
  }
  if (!quota.enabled) {
    return {
      available: false,
      reason: "disabled_for_institute",
      generationsUsed: quota.generationsUsed,
      generationLimit: quota.generationLimit,
    };
  }
  return {
    available: true,
    reason: "ready",
    generationsUsed: quota.generationsUsed,
    generationLimit: quota.generationLimit,
  };
}

/* ─── Progress channel (NDJSON producer/consumer) ────────────────────────── */

interface Channel<T> {
  push(item: T): void;
  close(): void;
  drain(): AsyncGenerator<T>;
}

function createChannel<T>(): Channel<T> {
  const buffer: T[] = [];
  let notify: (() => void) | null = null;
  let closed = false;
  return {
    push(item: T): void {
      buffer.push(item);
      notify?.();
    },
    close(): void {
      closed = true;
      notify?.();
    },
    async *drain(): AsyncGenerator<T> {
      for (;;) {
        while (buffer.length > 0) yield buffer.shift()!;
        if (closed) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
        notify = null;
      }
    },
  };
}

function failedEvent(error: unknown, requestId: string): AiProgressEvent {
  const envelope = toEnvelope(error, requestId);
  return {
    phase: "failed",
    errorCode: envelope.error.code,
    message: envelope.error.message,
  };
}

/**
 * Start a generation and stream NDJSON-able progress events
 * (`queued → … → done | fell_back | failed`). The Route Handler owns the
 * HTTP stream; this generator owns the orchestration.
 */
export async function* runGeneration(
  ctx: TenantContext,
  input: AiGenerationRequest,
  depsOverride?: AiDeps,
): AsyncGenerator<AiProgressEvent> {
  requireQuestionBankPermission(ctx, "question-bank:create");
  const request = AiGenerationRequestSchema.parse(input);

  // Teacher own-subject scope (ADR-5 row 10) before any spend.
  await withTenantTransaction(ctx, async (tx) => {
    const scope = await resolveSubjectScope(tx, ctx);
    assertSubjectInScope(scope, request.subjectId);
  });

  yield { phase: "queued", message: "Generation accepted." };

  let deps = depsOverride;
  if (deps === undefined) {
    const client = getAnthropic();
    if (client === null) {
      yield {
        phase: "failed",
        errorCode: "QBK_AI_DISABLED",
        message:
          "AI generation is not configured — set ANTHROPIC_API_KEY on the " +
          "server to enable it. Manual and random paper generation remain " +
          "available.",
      };
      return;
    }
    deps = {
      transport: createSdkTransport(client),
      store: createAiStore(ctx),
      breaker: getCircuitBreaker(),
    };
  }

  const channel = createChannel<AiProgressEvent>();
  const emit = (event: AiProgressEvent): void => channel.push(event);
  const run = (
    request.mode === "select"
      ? runSelectGeneration(request, deps, emit)
      : runDraftGeneration(request, deps, emit)
  )
    .catch((error: unknown) => {
      channel.push(failedEvent(error, ctx.requestId));
    })
    .finally(() => {
      channel.close();
    });

  yield* channel.drain();
  await run;
}

/** Stream-loss fallback: GET /api/v1/ai/generations/{id} (10 §7). */
export async function getGeneration(
  ctx: TenantContext,
  generationId: string,
): Promise<AiGenerationDto> {
  requireQuestionBankPermission(ctx, "question-bank:read");
  return withTenantTransaction(ctx, async (tx) => {
    const row = await tx.aiGeneration.findFirst({
      where: { id: generationId },
      select: {
        id: true,
        mode: true,
        channel: true,
        model: true,
        status: true,
        subjectId: true,
        classId: true,
        result: true,
        errorCode: true,
        inputTokens: true,
        outputTokens: true,
        costUsdMicros: true,
        createdAt: true,
      },
    });
    if (row === null) {
      throw notFoundError("QBK_GENERATION_NOT_FOUND", "Generation not found.");
    }
    const scope = await resolveSubjectScope(tx, ctx);
    if (scope !== null && !scope.has(row.subjectId)) {
      throw notFoundError("QBK_GENERATION_NOT_FOUND", "Generation not found.");
    }
    return {
      id: row.id,
      mode: row.mode as AiGenerationDto["mode"],
      channel: row.channel as AiGenerationDto["channel"],
      model: row.model,
      status: row.status as AiGenerationDto["status"],
      subjectId: row.subjectId,
      classId: row.classId,
      result: row.result,
      errorCode: row.errorCode,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costUsdMicros:
        row.costUsdMicros === null ? null : Number(row.costUsdMicros),
      createdAt: row.createdAt.toISOString(),
    };
  });
}
