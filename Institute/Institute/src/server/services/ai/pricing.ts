import type { AiUsage } from "@/server/services/ai/ports";

/**
 * Cost telemetry (10 §8): token counts → integer micro-USD. This is
 * operational telemetry in provider currency — deliberately NOT ADR-7 paisa,
 * never a ledger amount. Rates mirror the 10 §2 table; cache writes bill at
 * 1.25× input, cache reads at 0.1×, Batches at 50% of everything.
 */

interface ModelRates {
  /** USD micros per 1M input tokens. */
  inputPerMTok: number;
  /** USD micros per 1M output tokens. */
  outputPerMTok: number;
}

const RATES: Record<string, ModelRates> = {
  "claude-opus-4-8": { inputPerMTok: 5_000_000, outputPerMTok: 25_000_000 },
  "claude-sonnet-4-6": { inputPerMTok: 3_000_000, outputPerMTok: 15_000_000 },
  "claude-haiku-4-5": { inputPerMTok: 1_000_000, outputPerMTok: 5_000_000 },
};

/** Unknown model ids price at the Opus tier (never under-count spend). */
const FALLBACK_RATES = RATES["claude-opus-4-8"]!;

export function computeCostUsdMicros(
  model: string,
  usage: AiUsage,
  options?: { batch?: boolean },
): bigint {
  const rates = RATES[model] ?? FALLBACK_RATES;
  const inputCost =
    (usage.inputTokens +
      1.25 * usage.cacheWriteTokens +
      0.1 * usage.cacheReadTokens) *
    (rates.inputPerMTok / 1_000_000);
  const outputCost = usage.outputTokens * (rates.outputPerMTok / 1_000_000);
  const total = (inputCost + outputCost) * (options?.batch === true ? 0.5 : 1);
  return BigInt(Math.round(total));
}
