import { z } from "zod";

/**
 * Error contract (ADR-9/ADR-10).
 *
 * Every thrown domain error is an `AppError` carrying a machine-readable code
 * `<PREFIX>_<REASON>`. Route Handlers serialize errors to the `ErrorEnvelope`
 * shape; Server Actions never throw across the wire — they wrap envelopes in
 * an `ActionResult` (see `src/lib/result.ts`). Offline retry logic relies on
 * `isRetryableCode` to distinguish transient from terminal failures.
 */

/** Module error prefixes, in ADR-10 build order. */
export const MODULE_ERROR_PREFIXES = [
  "CLS", // classes
  "SUB", // subjects
  "STU", // students
  "TCH", // teachers
  "ATT", // attendance
  "FEE", // fees
  "EXP", // expenses
  "NTF", // notifications
  "DSH", // dashboard
  "ANN", // announcements
  "QBK", // question-bank
  "TST", // test-sessions
  "MRK", // marks
  "PTL", // portal
  "RPT", // reports
] as const;

/** Reserved global (non-module) prefixes (ADR-4). */
export const GLOBAL_ERROR_PREFIXES = [
  "AUTH", // authentication
  "VAL", // validation
  "TENANT", // tenancy
  "PERM", // permission
  "SYNC", // offline sync
  "RATE", // rate limiting
  "INT", // internal
] as const;

export type ModuleErrorPrefix = (typeof MODULE_ERROR_PREFIXES)[number];
export type GlobalErrorPrefix = (typeof GLOBAL_ERROR_PREFIXES)[number];
export type ErrorPrefix = ModuleErrorPrefix | GlobalErrorPrefix;

/** `<PREFIX>_<REASON>` upper-snake error code, e.g. `FEE_RECEIPT_ALREADY_VOIDED`. */
export type ErrorCode = `${ErrorPrefix}_${string}`;

/** Wire shape for HTTP errors and Server Action failures (ADR-9). */
export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
    requestId: string;
  };
}

export interface AppErrorOptions {
  /** Structured, safe-to-expose context (Zod issue paths for `VAL_*`). */
  details?: unknown;
  /** Original error, preserved for logging — never serialized to clients. */
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    status = 500,
    options?: AppErrorOptions,
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "AppError";
    this.code = code;
    this.status = status;
    this.details = options?.details;
  }
}

/** Prefixes whose failures the offline outbox may retry. */
const RETRYABLE_PREFIXES: ReadonlySet<string> = new Set([
  "SYNC",
  "RATE",
  "INT",
]);

/**
 * Retryable = transient (`SYNC_*`, `RATE_*`, `INT_*`). Everything else —
 * `VAL_*`, `PERM_*`, `AUTH_*` and all domain codes — is terminal: retrying an
 * invalid or forbidden mutation can never succeed.
 */
export function isRetryableCode(code: ErrorCode): boolean {
  const prefix = code.slice(0, code.indexOf("_"));
  return RETRYABLE_PREFIXES.has(prefix);
}

/** Serialize any thrown value to the ADR-9 envelope. Never leaks internals. */
export function toEnvelope(err: unknown, requestId: string): ErrorEnvelope {
  const appError =
    err instanceof AppError
      ? err
      : err instanceof z.ZodError
        ? validationError(err)
        : undefined;

  if (appError !== undefined) {
    return {
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details === undefined
          ? {}
          : { details: appError.details }),
        requestId,
      },
    };
  }

  return {
    error: {
      code: "INT_UNEXPECTED",
      message: "An unexpected error occurred.",
      requestId,
    },
  };
}

/** Zod parse failure → 400 `VAL_INVALID_INPUT` with issue paths in details. */
export function validationError(zodError: z.ZodError): AppError {
  return new AppError("VAL_INVALID_INPUT", "Input validation failed.", 400, {
    details: {
      issues: zodError.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        code: issue.code,
        message: issue.message,
      })),
    },
    cause: zodError,
  });
}

/** Permission denial → 403 `PERM_FORBIDDEN` (surfaced via `forbidden()` in the DAL). */
export function forbiddenError(
  message = "You do not have permission to perform this action.",
): AppError {
  return new AppError("PERM_FORBIDDEN", message, 403);
}

/** Missing entity → 404 with a module-specific code, e.g. `STU_NOT_FOUND`. */
export function notFoundError(code: ErrorCode, message: string): AppError {
  return new AppError(code, message, 404);
}

/* -------------------------------------------------------------------------- *
 * applyActionError — the client-safe form-error mapper (06 §5)
 * -------------------------------------------------------------------------- */

/**
 * Structural react-hook-form surface (typed here so this module never
 * imports react-hook-form — it is shared with server code).
 */
export interface FormErrorSink {
  setError(
    name: string,
    error: { type: string; message: string },
    options?: { shouldFocus?: boolean },
  ): void;
}

/** How the caller should present a non-field failure (06 §5 table). */
export type ActionErrorPresentation =
  | { kind: "fields"; issueCount: number }
  | { kind: "form"; code: ErrorCode; message: string }
  | { kind: "retryable"; code: ErrorCode; message: string };

const IssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});
const IssueDetailsSchema = z.object({ issues: z.array(IssueSchema) });

/**
 * Uniform ADR-9 error display (06 §5): `VAL_*` issues map back onto form
 * fields via `setError` (focus moves to the first invalid field); retryable
 * codes (`SYNC_*`, `RATE_*`, `INT_*`) are the caller's toast-with-retry;
 * everything else (domain codes, `PERM_*`, `AUTH_*`) is a form-level alert.
 * Returns what the caller should render — it never throws.
 */
export function applyActionError(
  form: FormErrorSink,
  error: ErrorEnvelope["error"],
): ActionErrorPresentation {
  if (error.code === "VAL_INVALID_INPUT") {
    const details = IssueDetailsSchema.safeParse(error.details);
    if (details.success && details.data.issues.length > 0) {
      details.data.issues.forEach((issue, index) => {
        form.setError(
          issue.path,
          { type: "server", message: issue.message },
          { shouldFocus: index === 0 },
        );
      });
      return { kind: "fields", issueCount: details.data.issues.length };
    }
  }
  if (isRetryableCode(error.code)) {
    return { kind: "retryable", code: error.code, message: error.message };
  }
  return { kind: "form", code: error.code, message: error.message };
}
