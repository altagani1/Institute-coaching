import "server-only";

import { cache } from "react";
import type { Session } from "next-auth";

import { AppError } from "@/lib/errors";
import { auth } from "@/server/auth";

/**
 * Session accessors for RSC pages, queries and Server Actions.
 *
 * These verify the encrypted session JWE (via Auth.js) and the absolute
 * lifetime; the full L1 DAL `verifySession()` (denylist pipeline, cache()
 * SessionContext, `unauthorized()` interrupts — 04 §2.2) is owned by
 * `src/server/dal/` and layers on top of `auth()` the same way.
 */

/** Current session or null. Memoized per request via React cache(). */
export const getSession = cache(async (): Promise<Session | null> => {
  return auth();
});

/** Session or `AUTH_UNAUTHENTICATED` AppError (401). */
export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (session === null || !session.user?.id) {
    throw new AppError(
      "AUTH_UNAUTHENTICATED",
      "You must be signed in to perform this action.",
      401,
    );
  }
  return session;
}
