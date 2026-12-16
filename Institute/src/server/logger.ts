import pino, { type Logger } from "pino";

/**
 * Operational logger (03 §3): pino, JSON to stdout in production (Vercel log
 * drain), pino-pretty ONLY in a dev TTY. `audit_logs` is the compliance
 * record (ADR-6) — this is telemetry; the two are never merged.
 *
 * Every request-scoped line carries `requestId` (minted in proxy.ts as
 * `req_<uuidv7>`); derive per-request loggers with `childLogger(ctx)` instead
 * of threading fields by hand.
 *
 * No `server-only` import here: pino must also run in seeds/tests (Node
 * without a React server condition). Client bundles never import from
 * `src/server` (ADR-1 boundaries enforce it).
 */

/** Redaction (binding, 03 §3): auth material + market-sensitive PII. */
const REDACT_PATHS = [
  "authorization",
  "cookie",
  "*.authorization",
  "*.cookie",
  "req.headers.authorization",
  "req.headers.cookie",
  "password",
  "passwordHash",
  "token",
  "refreshToken",
  "accessToken",
  "*.password",
  "*.passwordHash",
  "*.token",
  "*.refreshToken",
  "*.accessToken",
  "*.cnic",
  "*.bForm",
  "*.phone",
  "*.phones",
  "*.guardianPhone",
  "*.guardianCnic",
  // Sync mutation payloads are never logged wholesale (03 §3): log type,
  // mutationId, entityIds and sizes instead.
  "args",
  "*.args",
];

function buildLogger(): Logger {
  const isProduction = process.env.NODE_ENV === "production";
  const pretty = !isProduction && process.stdout.isTTY === true;
  return pino({
    level: process.env.LOG_LEVEL ?? (isProduction ? "info" : "debug"),
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    base: undefined, // drop pid/hostname noise; Vercel adds its own metadata
    ...(pretty
      ? {
          transport: {
            target: "pino-pretty",
            options: {
              colorize: true,
              translateTime: "SYS:HH:MM:ss.l",
              ignore: "pid,hostname",
            },
          },
        }
      : {}),
  });
}

export const logger: Logger = buildLogger();

/** Structural subset of TenantContext — platform surfaces omit instituteId. */
export interface LogContext {
  requestId: string;
  instituteId?: string;
  userId?: string;
  role?: string;
  onBehalfOf?: string;
  /** Wrapper metadata (03 §3): 'action' | 'route' | 'job' + handler name. */
  surface?: string;
  name?: string;
}

/** Request-keyed child logger; undefined fields are dropped. */
export function childLogger(ctx: LogContext): Logger {
  const bindings: Record<string, string> = { requestId: ctx.requestId };
  if (ctx.instituteId !== undefined) bindings.instituteId = ctx.instituteId;
  if (ctx.userId !== undefined) bindings.userId = ctx.userId;
  if (ctx.role !== undefined) bindings.role = ctx.role;
  if (ctx.onBehalfOf !== undefined) bindings.onBehalfOf = ctx.onBehalfOf;
  if (ctx.surface !== undefined) bindings.surface = ctx.surface;
  if (ctx.name !== undefined) bindings.name = ctx.name;
  return logger.child(bindings);
}
