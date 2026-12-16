import { createHash, timingSafeEqual } from "node:crypto";

import type { NextRequest } from "next/server";
import type { Session } from "next-auth";
import { Receiver } from "@upstash/qstash";
import { z } from "zod";

import { env } from "@/lib/env";
import {
  AppError,
  toEnvelope,
  forbiddenError,
  type ErrorEnvelope,
} from "@/lib/errors";
import { newId } from "@/lib/ids";
import { hasPermission, type Permission, type Role } from "@/lib/permissions";
import {
  verifyDeviceToken,
  type DeviceTokenContext,
} from "@/server/auth/device-token";
import { requireSession } from "@/server/auth/session";
import {
  checkRateLimit,
  RATE_LIMIT_POLICIES,
  type RateLimitPolicyKey,
  type RateLimitScope,
} from "@/server/http/rate-limit";
import { childLogger, type LogContext } from "@/server/logger";
import type { Logger } from "pino";

/**
 * Route Handler kit (03 §1.4, binding shape): the single wrapper every
 * `src/app/api/v1/**` handler goes through, so no handler hand-rolls
 * parse/auth/limit/error mapping. Pipeline per request:
 *
 *   requestId → authenticate (mode below) → rate limit (03 §6, keyed by the
 *   policy's scope) → permission (ADR-5 catalog) → Zod query/body parse →
 *   handler → JSON response | ADR-9 error envelope.
 *
 * Auth modes: `session` (Auth.js cookie via the L1 DAL), `device-jwt`
 * (04 §1.6 sync bearer), `cron-secret` (`Authorization: Bearer CRON_SECRET`,
 * Vercel Cron), `qstash-signature` (`Upstash-Signature` over the raw body),
 * `public`. The doc's `webhook:sms` mode ships with the notifications stage
 * (09 §6) — nothing consumes it yet.
 *
 * Errors: the wrapper is the single try/catch (03 §2.2). `AppError` →
 * `{ error: { code, message, details, requestId } }` with its httpStatus;
 * `ZodError` → 400 `VAL_INVALID_INPUT`; anything else → 500 `INT_UNEXPECTED`
 * with the stack logged, never serialized. Exactly one pino line per request:
 * method, path, status, ms, requestId, code?.
 *
 * QStash signing keys are read via `process.env` (like `lockout.ts`) so the
 * lazily-cached `env` parse never freezes a missing key for the process.
 */

export type RouteAuthMode =
  | "session"
  | "device-jwt"
  | "cron-secret"
  | "qstash-signature"
  | "public";

type RouteParams = Record<string, string | string[] | undefined>;

/** Arguments every handler receives, regardless of auth mode. */
export interface RouteBaseArgs<TBody, TQuery> {
  request: NextRequest;
  /** Awaited dynamic segment params (Next 16: `params` is a Promise). */
  params: RouteParams;
  requestId: string;
  /** Parsed body — `undefined` unless a `body` schema was configured. */
  body: TBody;
  /** Parsed query — `undefined` unless a `query` schema was configured. */
  query: TQuery;
  /** Request-scoped pino child logger (carries requestId + identity). */
  log: Logger;
}

interface RouteAuthArgs {
  session: { session: Session };
  "device-jwt": { device: DeviceTokenContext };
  "cron-secret": Record<never, never>;
  "qstash-signature": Record<never, never>;
  public: Record<never, never>;
}

export type RouteArgs<
  A extends RouteAuthMode,
  TBody,
  TQuery,
> = RouteBaseArgs<TBody, TQuery> & RouteAuthArgs[A];

type SchemaInput = z.ZodType | undefined;
type Parsed<S extends SchemaInput> = S extends z.ZodType
  ? z.output<S>
  : undefined;

/** `permission` is only meaningful where a role exists (session/device). */
type PermissionConfig<A extends RouteAuthMode> = A extends
  | "session"
  | "device-jwt"
  ? { permission?: Permission }
  : { permission?: never };

export type RouteConfig<
  A extends RouteAuthMode,
  B extends SchemaInput,
  Q extends SchemaInput,
> = {
  auth: A;
  /** 03 §6 policy key; scope→identifier resolution happens in the wrapper. */
  rateLimit?: RateLimitPolicyKey;
  body?: B;
  query?: Q;
  /**
   * Returns a `Response` (passed through), `undefined` (204), or any JSON
   * value (`Response.json(...)`, 200).
   */
  handler: (args: RouteArgs<A, Parsed<B>, Parsed<Q>>) => unknown;
} & PermissionConfig<A>;

/** What Next 16 passes as the Route Handler's second argument. */
interface HandlerContext {
  params?: Promise<RouteParams>;
}

export type RouteHandler = (
  request: NextRequest,
  context?: HandlerContext,
) => Promise<Response>;

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

/** Identity extracted by the auth step — feeds rate-limit keys + permission. */
interface RouteIdentity {
  userId?: string;
  role?: Role;
  sessionId?: string;
  deviceId?: string;
  instituteId?: string | null;
}

interface AuthOutcome {
  identity: RouteIdentity;
  /** The mode-specific handler argument (`{ session }` / `{ device }` / {}). */
  args: Record<string, unknown>;
}

function bearerToken(request: NextRequest): string | null {
  const header = request.headers.get("authorization");
  if (header === null || !/^bearer /i.test(header)) return null;
  return header.slice("bearer ".length).trim();
}

/** Constant-time string comparison (hash first: inputs differ in length). */
function secretsEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

async function authenticateSession(): Promise<AuthOutcome> {
  // Throws AUTH_UNAUTHENTICATED (401) when there is no valid session — the
  // same L1 DAL check every surface starts with (04 §2.2).
  const session = await requireSession();
  return {
    identity: {
      userId: session.user.id,
      role: session.user.role,
      sessionId: session.user.sessionId,
      instituteId: session.user.instituteId,
    },
    args: { session },
  };
}

async function authenticateDeviceJwt(
  request: NextRequest,
): Promise<AuthOutcome> {
  const token = bearerToken(request);
  if (token === null) {
    throw new AppError(
      "AUTH_UNAUTHENTICATED",
      "Missing sync bearer token.",
      401,
    );
  }
  const device = await verifyDeviceToken(token);
  return {
    identity: {
      userId: device.userId,
      role: device.role,
      sessionId: device.sessionId,
      ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
      instituteId: device.instituteId,
    },
    args: { device },
  };
}

function authenticateCronSecret(request: NextRequest): AuthOutcome {
  const token = bearerToken(request);
  if (token === null || !secretsEqual(token, env.CRON_SECRET)) {
    // Uniform 401 — no oracle for whether the header or the secret was wrong.
    throw new AppError("AUTH_UNAUTHENTICATED", "Invalid cron secret.", 401);
  }
  return { identity: {}, args: {} };
}

async function authenticateQstash(
  request: NextRequest,
  rawBody: string,
): Promise<AuthOutcome> {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey) {
    throw new AppError(
      "INT_NOT_CONFIGURED",
      "QStash signature verification is not configured — set " +
        "QSTASH_CURRENT_SIGNING_KEY (and QSTASH_NEXT_SIGNING_KEY) to enable " +
        "/api/v1/jobs/* (09 §5).",
      501,
    );
  }
  const signature = request.headers.get("upstash-signature");
  if (signature === null) {
    throw new AppError(
      "AUTH_UNAUTHENTICATED",
      "Missing Upstash-Signature header.",
      401,
    );
  }
  const receiver = new Receiver({
    currentSigningKey,
    ...(nextSigningKey ? { nextSigningKey } : {}),
  });
  let valid = false;
  try {
    valid = await receiver.verify({ signature, body: rawBody });
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AppError(
      "AUTH_UNAUTHENTICATED",
      "Invalid QStash signature.",
      401,
    );
  }
  return { identity: {}, args: {} };
}

async function authenticate(
  mode: RouteAuthMode,
  request: NextRequest,
  rawBody: string,
): Promise<AuthOutcome> {
  switch (mode) {
    case "session":
      return authenticateSession();
    case "device-jwt":
      return authenticateDeviceJwt(request);
    case "cron-secret":
      return authenticateCronSecret(request);
    case "qstash-signature":
      return authenticateQstash(request, rawBody);
    case "public":
      return { identity: {}, args: {} };
  }
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded !== null) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.headers.get("x-real-ip") ?? "unknown";
}

/** Resolve the policy scope to a concrete key (03 §6 "meaningful keys"). */
function rateLimitIdentifier(
  scope: RateLimitScope,
  identity: RouteIdentity,
  request: NextRequest,
  pathname: string,
): string {
  switch (scope) {
    case "user":
      return identity.userId ?? clientIp(request);
    case "session":
      return identity.sessionId ?? clientIp(request);
    case "device":
      // Sessions without a registered device fall back to the session key,
      // so unregistered clients cannot dodge the budget.
      return identity.deviceId ?? identity.sessionId ?? clientIp(request);
    case "institute":
      return identity.instituteId ?? identity.userId ?? clientIp(request);
    case "provider":
      // One webhook provider per route — the pathname is the provider key.
      return pathname;
    case "ip":
      return clientIp(request);
  }
}

async function enforceRateLimit(
  key: RateLimitPolicyKey,
  identity: RouteIdentity,
  request: NextRequest,
  pathname: string,
): Promise<void> {
  const policy = RATE_LIMIT_POLICIES[key];
  const identifier = rateLimitIdentifier(
    policy.scope,
    identity,
    request,
    pathname,
  );
  const decision = await checkRateLimit(key, identifier);
  if (!decision.success) {
    throw new AppError("RATE_LIMITED", "Too many requests — slow down.", 429, {
      details: { retryAfterSeconds: decision.retryAfterSeconds },
    });
  }
}

// ---------------------------------------------------------------------------
// Parsing + responses
// ---------------------------------------------------------------------------

function parseJsonBody(rawBody: string): unknown {
  if (rawBody.length === 0) return {};
  try {
    return JSON.parse(rawBody) as unknown;
  } catch (cause) {
    throw new AppError("VAL_INVALID_INPUT", "Request body must be JSON.", 400, {
      cause,
    });
  }
}

function statusOf(error: unknown): number {
  if (error instanceof AppError) return error.status;
  if (error instanceof z.ZodError) return 400;
  return 500;
}

function errorResponse(
  envelope: ErrorEnvelope,
  status: number,
  requestId: string,
): Response {
  const headers = new Headers({ "x-request-id": requestId });
  if (envelope.error.code === "RATE_LIMITED") {
    const details = envelope.error.details as
      | { retryAfterSeconds?: number }
      | undefined;
    headers.set("Retry-After", String(details?.retryAfterSeconds ?? 60));
  }
  return Response.json(envelope, { status, headers });
}

function successResponse(result: unknown, requestId: string): Response {
  if (result instanceof Response) {
    if (!result.headers.has("x-request-id")) {
      result.headers.set("x-request-id", requestId);
    }
    return result;
  }
  if (result === undefined) {
    return new Response(null, {
      status: 204,
      headers: { "x-request-id": requestId },
    });
  }
  return Response.json(result, { headers: { "x-request-id": requestId } });
}

// ---------------------------------------------------------------------------
// createRoute
// ---------------------------------------------------------------------------

export function createRoute<
  A extends RouteAuthMode,
  B extends SchemaInput = undefined,
  Q extends SchemaInput = undefined,
>(config: RouteConfig<A, B, Q>): RouteHandler {
  // Fail fast at module load: a permission check without a role is a
  // programming error, not a request-time condition.
  if (
    config.permission !== undefined &&
    config.auth !== "session" &&
    config.auth !== "device-jwt"
  ) {
    throw new Error(
      `createRoute: permission '${config.permission}' requires auth mode ` +
        `'session' or 'device-jwt', got '${config.auth}'.`,
    );
  }

  return async function routeHandler(
    request: NextRequest,
    context?: HandlerContext,
  ): Promise<Response> {
    const startedAt = Date.now();
    const requestId = request.headers.get("x-request-id") ?? newId();
    const pathname = new URL(request.url).pathname;
    let log = childLogger({ requestId, surface: "route" });
    let response: Response;
    let errorCode: string | undefined;

    try {
      // Raw body is read exactly once: QStash verifies the exact bytes, and
      // the body schema parses the same text afterwards.
      const method = request.method.toUpperCase();
      const wantsBody =
        config.auth === "qstash-signature" ||
        (config.body !== undefined && method !== "GET" && method !== "HEAD");
      const rawBody = wantsBody ? await request.text() : "";

      const { identity, args: authArgs } = await authenticate(
        config.auth,
        request,
        rawBody,
      );

      const logCtx: LogContext = { requestId, surface: "route" };
      if (identity.userId !== undefined) logCtx.userId = identity.userId;
      if (identity.role !== undefined) logCtx.role = identity.role;
      if (identity.instituteId != null) {
        logCtx.instituteId = identity.instituteId;
      }
      log = childLogger(logCtx);

      if (config.rateLimit !== undefined) {
        await enforceRateLimit(config.rateLimit, identity, request, pathname);
      }

      if (config.permission !== undefined) {
        if (
          identity.role === undefined ||
          !hasPermission(identity.role, config.permission)
        ) {
          throw forbiddenError();
        }
      }

      const query =
        config.query === undefined
          ? undefined
          : config.query.parse(
              Object.fromEntries(new URL(request.url).searchParams),
            );
      const body =
        config.body === undefined
          ? undefined
          : config.body.parse(parseJsonBody(rawBody));

      const params = context?.params !== undefined ? await context.params : {};

      const result = await config.handler({
        request,
        params,
        requestId,
        body: body as Parsed<B>,
        query: query as Parsed<Q>,
        log,
        ...authArgs,
      } as RouteArgs<A, Parsed<B>, Parsed<Q>>);

      response = successResponse(result, requestId);
    } catch (error) {
      const envelope = toEnvelope(error, requestId);
      errorCode = envelope.error.code;
      response = errorResponse(envelope, statusOf(error), requestId);
      if (response.status >= 500) {
        // Stack stays server-side (03 §2.2) — the envelope never carries it.
        log.error({ err: error }, "route handler failed");
      }
    }

    const line = {
      method: request.method,
      path: pathname,
      status: response.status,
      ms: Date.now() - startedAt,
      ...(errorCode !== undefined ? { code: errorCode } : {}),
    };
    if (response.status >= 500) log.error(line, "request");
    else if (response.status >= 400) log.warn(line, "request");
    else log.info(line, "request");

    return response;
  };
}
