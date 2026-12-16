import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marks Auth() invocations whose Set-Cookie headers actually reach the
 * browser — i.e. requests flowing through the real Auth.js Route Handlers in
 * `src/app/api/v1/auth/[...nextauth]/route.ts`.
 *
 * Why: `auth()` called from RSC/Server Actions discards the session
 * response's Set-Cookie headers (next-auth v5 `lib/index.ts`
 * `parseSessionResponse`). If the `jwt` callback rotated the refresh secret
 * on such a call, the DB would advance while the client kept the old cookie
 * — after the 60 s grace window that reads as token theft and falsely
 * revokes the session. So refresh rotation is only performed inside this
 * context; everywhere else a stale access tier is tolerated read-only (the
 * SessionProvider poll against `/api/v1/auth/session` performs the actual
 * rotation within minutes, and the DAL denylist owns immediate revocation —
 * 04 §1.5, §2.2).
 */
const storage = new AsyncLocalStorage<{ canRotate: boolean }>();

export function withRotationAllowed<T>(fn: () => T): T {
  return storage.run({ canRotate: true }, fn);
}

export function rotationAllowed(): boolean {
  return storage.getStore()?.canRotate === true;
}
