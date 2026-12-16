import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

import {
  AiTransportError,
  type AiCompletion,
  type AiTransport,
  type AiTransportRequest,
  type AiUsage,
} from "@/server/services/ai/ports";

/**
 * Anthropic singleton + SDK transport adapter (10 §1): the `@anthropic-ai/sdk`
 * TypeScript SDK is the ONLY transport — no raw fetch. `ANTHROPIC_API_KEY`
 * is optional (10 §7 disabled-state): absent key ⇒ `getAnthropic()` returns
 * null and the feature degrades to a setup-hint card, never a crash.
 *
 * Model ids are configuration, not scattered literals (10 §2). Params
 * verified against the installed SDK (0.115.0): `claude-opus-4-8` rejects
 * `temperature`/`top_p` — adaptive thinking is the only knob; structured
 * outputs ride `output_config.format` via `zodOutputFormat`; DRAFT calls
 * stream (`messages.stream` + `finalMessage`) to dodge HTTP timeouts on
 * long outputs; SELECT uses `messages.parse`.
 */

export {
  DRAFT_MODEL,
  DEFAULT_SELECT_MODEL,
  SELECT_COST_MODEL,
  DRAFT_MAX_TOKENS,
  SELECT_MAX_TOKENS,
} from "@/server/services/ai/models";

let cachedClient: Anthropic | null | undefined;

/** `null` when ANTHROPIC_API_KEY is unset — callers surface the setup hint. */
export function getAnthropic(): Anthropic | null {
  if (cachedClient !== undefined) return cachedClient;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  cachedClient =
    apiKey !== undefined && apiKey !== ""
      ? // SDK built-in exponential backoff covers 429/5xx (10 §5 — do not
        // hand-roll transport retries).
        new Anthropic({ apiKey, maxRetries: 2 })
      : null;
  return cachedClient;
}

/** Test hook. */
export function resetAnthropicForTests(): void {
  cachedClient = undefined;
}

function mapUsage(usage: Anthropic.Usage): AiUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

function systemBlocks(
  request: AiTransportRequest,
): Anthropic.TextBlockParam[] {
  return request.system.map((block) => ({
    type: "text" as const,
    text: block.text,
    ...(block.cache !== undefined
      ? {
          cache_control: {
            type: "ephemeral" as const,
            ...(block.cache === "1h" ? { ttl: "1h" as const } : {}),
          },
        }
      : {}),
  }));
}

/** Terminal-attempt guard (10 §5 rung 1): refusal / truncation. */
function assertCompleted(message: Anthropic.Message): void {
  if (message.stop_reason === "max_tokens") {
    throw new AiTransportError(
      null,
      "The model ran out of output tokens before completing the JSON.",
      true,
    );
  }
  if (message.stop_reason === "refusal") {
    throw new AiTransportError(null, "The model declined this request.", true);
  }
}

function extractJson(message: Anthropic.Message): unknown {
  const text = message.content
    .filter(
      (block): block is Anthropic.TextBlock => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Unparseable output flows into the Zod rung as a schema failure —
    // the repair retry gets its shot (10 §5).
    return null;
  }
}

function mapSdkError(error: unknown): never {
  if (error instanceof AiTransportError) throw error;
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === "number" ? error.status : null;
    throw new AiTransportError(status, error.message);
  }
  throw new AiTransportError(
    null,
    error instanceof Error ? error.message : "AI transport failure.",
  );
}

/** The real transport — everything the orchestrators know about the SDK. */
export function createSdkTransport(client: Anthropic): AiTransport {
  return {
    async complete(request: AiTransportRequest): Promise<AiCompletion> {
      const params: Anthropic.MessageCreateParamsNonStreaming = {
        model: request.model,
        max_tokens: request.maxTokens,
        thinking: { type: "adaptive" },
        system: systemBlocks(request),
        messages: [{ role: "user", content: request.userText }],
        output_config: {
          format: zodOutputFormat(request.schema),
          ...(request.effort !== undefined
            ? { effort: request.effort }
            : {}),
        },
      };

      try {
        if (request.stream) {
          const stream = client.messages.stream(params);
          const message = await stream.finalMessage();
          assertCompleted(message);
          return {
            json: extractJson(message),
            usage: mapUsage(message.usage),
            model: message.model,
          };
        }
        const message = await client.messages.parse(params);
        assertCompleted(message);
        return {
          json: message.parsed_output ?? extractJson(message),
          usage: mapUsage(message.usage),
          model: message.model,
        };
      } catch (error) {
        mapSdkError(error);
      }
    },
  };
}
