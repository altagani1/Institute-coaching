import type { Role } from "@/lib/permissions";

/**
 * Route classification for the optimistic proxy matrix (04 §2.1) and the
 * post-login redirect logic. Isomorphic on purpose: `src/proxy.ts`, Server
 * Actions and the login form all consume the same helpers, so the redirect
 * behavior can never drift between layers. None of this is authorization —
 * the DAL re-checks every request (04 §2.2).
 */

/** Routes in the `(auth)` group — reachable without a session. */
export const AUTH_ROUTES = [
  "/login",
  "/forgot-password",
  "/change-password",
] as const;

/** The forced password-change route (users.must_change_password). */
export const CHANGE_PASSWORD_ROUTE = "/change-password";

/**
 * URL prefixes of the super-admin platform module. The `(platform)` route
 * group contributes no URL segment (04 route-map style, e.g.
 * `(platform)/security`): the console lives at `/institutes[/…]`, with
 * `/platform` reserved for later platform surfaces (security, sync ops).
 */
export const PLATFORM_PREFIXES = ["/institutes", "/platform"] as const;

/** Landing page of the platform console (institutes list). */
export const PLATFORM_HOME = "/institutes";

/** Landing page of the teacher portal (07 §7 composition surface). */
export const PORTAL_HOME = "/portal";

/** True for `(auth)` group paths that must never require a session. */
export function isPublicAuthPath(pathname: string): boolean {
  return pathname === "/login" || pathname === "/forgot-password";
}

/** True for any `(auth)` group path (public pages + forced change-password). */
export function isAuthGroupPath(pathname: string): boolean {
  return AUTH_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}

/** True for `(platform)` module paths — coarse `super_admin` gate (04 §3.1). */
export function isPlatformPath(pathname: string): boolean {
  return PLATFORM_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Landing route per role (04 §3.1: platform for super_admin; teachers land
 * on the portal per 07 §7 — their dashboard variant lives there; everyone
 * else on the dashboard).
 */
export function roleHome(role: Role | undefined): string {
  if (role === "super_admin") return PLATFORM_HOME;
  if (role === "teacher") return PORTAL_HOME;
  return "/dashboard";
}

/**
 * Sanitize a `?next=` redirect target: only same-origin absolute paths are
 * honored (open-redirect guard). Returns `undefined` for anything else so
 * callers fall back to `roleHome`.
 */
export function sanitizeNextPath(next: string | null | undefined): string | undefined {
  if (typeof next !== "string" || next.length === 0) return undefined;
  // Must be an absolute path; reject protocol-relative ("//evil.com"),
  // scheme-qualified ("https://…") and backslash-smuggled targets.
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return undefined;
  }
  // Never bounce back into the auth group.
  if (isAuthGroupPath(next)) return undefined;
  return next;
}
