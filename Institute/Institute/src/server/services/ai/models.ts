/**
 * Model routing constants (10 §2) — configuration, not scattered literals:
 * a model upgrade is a one-line change here plus prompt re-tuning. Pure
 * module (no SDK import) so the orchestrators stay unit-testable.
 */

/** DRAFT mode — question authorship quality is the product (10 §2). */
export const DRAFT_MODEL = "claude-opus-4-8";

/** SELECT mode default (10 §2; `ai_select_model` can override per institute). */
export const DEFAULT_SELECT_MODEL = "claude-opus-4-8";

/** The sanctioned SELECT cost lever (10 §2). */
export const SELECT_COST_MODEL = "claude-sonnet-4-6";

export const DRAFT_MAX_TOKENS = 16_000;
export const SELECT_MAX_TOKENS = 8_000;
