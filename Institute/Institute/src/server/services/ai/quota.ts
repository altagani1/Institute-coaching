import { AppError } from "@/lib/errors";
import type { QuotaState } from "@/server/services/ai/ports";

/**
 * Quota enforcement (10 §8): checked pre-flight against `institute_settings`
 * ceilings + the `ai_usage_monthly` counters (month resolved in the
 * institute timezone — the store owns that). Breach ⇒
 * `QBK_AI_QUOTA_EXCEEDED` with the reset date in `details`; the random
 * generator remains available (it is free). Pure module — unit-tested.
 */

/** First day of the month AFTER `period` — the quota reset date. */
export function quotaResetDate(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`;
}

export function assertQuota(state: QuotaState): void {
  if (!state.enabled) {
    throw new AppError(
      "QBK_AI_DISABLED",
      "AI generation is disabled for this institute.",
      403,
    );
  }
  const resetsOn = quotaResetDate(state.period);
  if (state.generationsUsed >= state.generationLimit) {
    throw new AppError(
      "QBK_AI_QUOTA_EXCEEDED",
      `This month's AI generation limit (${state.generationLimit}) is used up.`,
      429,
      { details: { resetsOn, limit: state.generationLimit } },
    );
  }
  if (state.costUsedUsdMicros >= state.costCeilingUsdMicros) {
    throw new AppError(
      "QBK_AI_QUOTA_EXCEEDED",
      "This month's AI cost ceiling has been reached.",
      429,
      {
        details: {
          resetsOn,
          ceilingUsdMicros: state.costCeilingUsdMicros.toString(),
        },
      },
    );
  }
}
