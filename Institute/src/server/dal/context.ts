import "server-only";

import { cache } from "react";
import { headers } from "next/headers";
import { forbidden } from "next/navigation";
import type { Session } from "next-auth";

import { AppError, forbiddenError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { hasPermission, type Permission } from "@/lib/permissions";
import { requireSession } from "@/server/auth/session";
import type { TenantContext } from "@/server/db/tenant";
import { logger } from "@/server/logger";

/**
 * DAL request context (04 §2.2 L1 + §2.3 L2): every RSC read, Server Action
 * and session Route Handler builds its `TenantContext` here — session
 * verification and tenancy are DAL concerns, never trusted from the caller
 * (`proxy.ts` is optimistic-redirect-only).
 *
 * Surface translation rule (03 §2.2): these helpers throw typed `AppError`s
 * and never call auth interrupts themselves — except `ensurePermission`,
 * the explicit RSC-surface helper that calls `forbidden()` directly. The DAL
 * stays surface-agnostic because the same functions run under Route Handlers
 * and (in Stage C) sync appliers, where interrupts are meaningless.
 */

export type { TenantContext } from "@/server/db/tenant";

/**
 * Session → TenantContext for the RSC/Server-Action surface. Memoized per
 * request with React `cache()` — nested queries share one context object,
 * which also makes downstream `cache()`-keyed helpers (teacher scope) hit.
 *
 * Throws `AUTH_UNAUTHENTICATED` (no/invalid session — callers on the render
 * path convert to `unauthorized()`) or `TENANT_NO_CONTEXT` (a super_admin
 * session outside impersonation has no tenant; tenant DAL reads are
 * impossible by construction, per ADR-2's no-standing-grants rule).
 */
export const buildTenantContext = cache(async (): Promise<TenantContext> => {
  const session = await requireSession();
  const requestId =
    (await headers()).get("x-request-id") ?? // minted in proxy.ts
    newId();
  return tenantContextFromSession(session, requestId);
});

/**
 * Pure builder shared with the Route Handler kit (which has its own
 * session/requestId plumbing and must not depend on `next/headers`).
 */
export function tenantContextFromSession(
  session: Session,
  requestId: string,
): TenantContext {
  const { user } = session;
  if (user.instituteId === null || user.instituteId === "") {
    throw new AppError(
      "TENANT_NO_CONTEXT",
      "This account has no institute context. Super admins access tenant " +
        "data only through audited impersonation (ADR-2).",
      403,
    );
  }
  return {
    instituteId: user.instituteId,
    userId: user.id,
    role: user.role,
    requestId,
    ...(user.onBehalfOf !== undefined ? { onBehalfOf: user.onBehalfOf } : {}),
  };
}

/**
 * L2 base-permission gate (ADR-5 catalog). Throws `PERM_FORBIDDEN` (403);
 * Route Handlers serialize it, Server Actions wrap it in an ActionResult,
 * and RSC surfaces convert it via `ensurePermission` / the queries.ts guard.
 * Necessary, never sufficient: scoped roles additionally pass the data-scope
 * assertions (teacher-scope.ts).
 *
 * NOTE(Stage C+): 04 §2.3 requires denials to be audited
 * (`auth.permission.denied`) — the services layer owns that write once
 * mutations land; here it is telemetry only.
 */
export function requirePermission(
  ctx: TenantContext,
  permission: Permission,
): void {
  if (!hasPermission(ctx.role, permission)) {
    logger.warn(
      {
        requestId: ctx.requestId,
        userId: ctx.userId,
        role: ctx.role,
        permission,
      },
      "permission denied",
    );
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

/**
 * RSC/render-surface variant (04 §2.4): a valid session lacking permission
 * renders `src/app/forbidden.tsx` via the Next 16 `forbidden()` interrupt
 * (`experimental.authInterrupts` is enabled). Use in pages/layouts/queries;
 * everywhere else use `requirePermission`.
 */
export function ensurePermission(
  ctx: TenantContext,
  permission: Permission,
): void {
  try {
    requirePermission(ctx, permission);
  } catch {
    forbidden();
  }
}
