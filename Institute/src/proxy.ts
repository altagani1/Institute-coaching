import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import type { JWT } from "next-auth/jwt";

import {
  CHANGE_PASSWORD_ROUTE,
  isPlatformPath,
  isPublicAuthPath,
  roleHome,
  sanitizeNextPath,
} from "@/lib/auth-routes";
import { env } from "@/lib/env";

/**
 * Proxy (formerly middleware) — Node runtime.
 *
 * L0 of the request-protection layers (04 §2.1): OPTIMISTIC checks only.
 * It decodes the session JWE (CPU-only — no Redis, no Postgres, no denylist)
 * to route signed-out users to /login, signed-in users away from the auth
 * pages, force the change-password flow, and apply the coarse role gate for
 * the platform module. This is UX, not security — the DAL re-verifies every
 * RSC read, Server Action and Route Handler (04 §2.2).
 *
 * It also mints the per-request id that downstream logging, error envelopes
 * and audit logs correlate on (ADR-9).
 */

async function readSessionToken(request: NextRequest): Promise<JWT | null> {
  try {
    return await getToken({
      req: request,
      secret: env.AUTH_SECRET,
      secureCookie: env.AUTH_URL.startsWith("https://"),
    });
  } catch {
    // Malformed/undecryptable cookie — treat as signed out (optimistic layer).
    return null;
  }
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const requestId = crypto.randomUUID();

  // Forward the id to route handlers / server components via request headers,
  // and expose it on the response for client-side correlation.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-request-id", requestId);

  const pass = (): NextResponse => {
    const response = NextResponse.next({
      request: { headers: requestHeaders },
    });
    response.headers.set("x-request-id", requestId);
    return response;
  };
  const redirect = (to: string): NextResponse => {
    const response = NextResponse.redirect(new URL(to, request.url));
    response.headers.set("x-request-id", requestId);
    return response;
  };

  const { pathname, search } = request.nextUrl;

  // API routes never get redirects — Route Handlers return 401/403 JSON
  // envelopes themselves (04 §2.4); webhooks are signature-verified instead.
  if (pathname.startsWith("/api/")) return pass();

  // PWA surfaces are session-free (05 §1.3–§1.5): `/sw.js` must always be
  // fetchable (`updateViaCache: 'none'` revalidates its bytes even with a
  // stale cookie — a login redirect would break the update cycle), and
  // `/shell` is precached at SW install (a redirect would cache the login
  // page AS the shell). The shell document holds no data; the offline
  // session snapshot gates what it renders client-side (05 §7).
  if (pathname === "/sw.js" || pathname === "/shell") return pass();

  const token = await readSessionToken(request);
  const signedIn = token !== null && typeof token.sub === "string";

  // (auth) group public pages: signed-in users bounce to their role home.
  if (isPublicAuthPath(pathname)) {
    if (signedIn) {
      if (token.mustChangePassword === true) {
        return redirect(CHANGE_PASSWORD_ROUTE);
      }
      const next = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
      return redirect(next ?? roleHome(token.role));
    }
    return pass();
  }

  if (pathname.startsWith(CHANGE_PASSWORD_ROUTE)) {
    if (!signedIn) {
      return redirect(`/login?next=${encodeURIComponent(pathname)}`);
    }
    return pass();
  }

  // Everything else is app surface: a session cookie is required.
  if (!signedIn) {
    const next = encodeURIComponent(`${pathname}${search}`);
    return redirect(`/login?next=${next}`);
  }

  // Forced password rotation (users.must_change_password).
  if (token.mustChangePassword === true) {
    return redirect(CHANGE_PASSWORD_ROUTE);
  }

  // Role landing: `/` goes to the role home (platform console for
  // super_admin, /portal for teachers, /dashboard otherwise). During
  // impersonation the token role reads 'admin', so `/` stays on /dashboard.
  if (pathname === "/") {
    return redirect(roleHome(token.role));
  }

  // Coarse role gate (04 §3.1): (platform) is super_admin only. UX, not
  // security — the platform layout re-checks and renders forbidden().
  if (isPlatformPath(pathname) && token.role !== "super_admin") {
    return redirect(roleHome(token.role));
  }

  return pass();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico
     * - public assets (svg, png, jpg, jpeg, gif, webp, ico, manifest, sw)
     */
    "/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|webmanifest|js\\.map)$).*)",
  ],
};
