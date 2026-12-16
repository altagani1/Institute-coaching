import { AppError } from "@/lib/errors";
import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { checkRateLimit } from "@/server/http/rate-limit";
import {
  AiGenerationRequestSchema,
  runGeneration,
} from "@/server/services/ai/ai-paper-service";

/**
 * `POST /api/v1/ai/generations` (10 §1/§7, 03 §10.2): starts a SELECT or
 * DRAFT generation and streams NDJSON progress events
 * (`{phase: 'queued'|'preparing'|'generating'|'validating'|'saving'|'done'|
 * 'fell_back'|'failed', …}`) so the teacher sees liveness during a
 * multi-minute Opus run. A Route Handler (not a Server Action) because it is
 * a long-lived streaming HTTP response.
 *
 * Auth: session + `question-bank:create` (teacher own subjects re-checked in
 * the service). Rate limits are dual-budget (03 §6): 5/min per user via the
 * wrapper + 30/h per institute checked here.
 */
export const maxDuration = 300;

export const POST = createRoute({
  auth: "session",
  permission: "question-bank:create",
  rateLimit: "ai-generations",
  body: AiGenerationRequestSchema,
  handler: async ({ session, body, requestId }) => {
    const ctx = tenantContextFromSession(session, requestId);

    // Second budget: 30/h per institute (10 §7).
    const institute = await checkRateLimit(
      "ai-generations-institute",
      ctx.instituteId,
    );
    if (!institute.success) {
      throw new AppError(
        "RATE_LIMITED",
        "This institute's hourly AI budget is used up — try again later.",
        429,
        { details: { retryAfterSeconds: institute.retryAfterSeconds } },
      );
    }

    const encoder = new TextEncoder();
    const events = runGeneration(ctx, body);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const event of events) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify(event)}\n`),
            );
          }
        } catch {
          // The generator serializes its own failures as {phase:'failed'};
          // anything reaching here means the client went away mid-stream.
        } finally {
          controller.close();
        }
      },
      cancel() {
        void events.return(undefined);
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  },
});
