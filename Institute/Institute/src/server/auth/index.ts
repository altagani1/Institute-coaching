import NextAuth from "next-auth";

import { authConfig } from "@/server/auth/config";

/**
 * Auth.js v5 instance (04 §1.1). `handlers` are mounted at
 * `src/app/api/v1/auth/[...nextauth]/route.ts` (wrapped in the rotation
 * context); `auth` / `signIn` / `signOut` / `unstable_update` are consumed
 * by `session.ts`, `actions.ts` and the DAL.
 */
export const { handlers, auth, signIn, signOut, unstable_update } =
  NextAuth(authConfig);
