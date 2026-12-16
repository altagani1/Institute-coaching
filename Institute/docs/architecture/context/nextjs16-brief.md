# Next.js 16.2 Constraints Brief (this repo runs next@16.2.12)

Distilled from the bundled docs at `node_modules/next/dist/docs/` (paths cited). **This version differs from older Next.js — do not use training-data idioms.** Any architecture text that references the old idioms is wrong.

## Non-negotiable differences vs Next.js ≤15

1. **`proxy.ts` replaces `middleware.ts`.** File is `proxy.ts` at root (or `src/`), export is `proxy`, runs on **Node.js runtime only** (edge runtime NOT supported). Config rename: `skipProxyUrlNormalize`. (upgrading/version-16.md)
2. **All request APIs are async**: `await cookies()`, `await headers()`, `await draftMode()`, `await params`, `await searchParams`. (version-16.md)
3. **Cache Components is the caching model.** Enable `cacheComponents: true` in next.config.ts. Use the `'use cache'` directive (file/function/component level) + `cacheLife('seconds'|'minutes'|'hours'|'days'|'weeks'|'max'|custom)` + `cacheTag(...)`. This replaces PPR flags and largely replaces route segment configs. Static shell + streamed dynamic holes is automatic. (getting-started/08-caching.md, api-reference/directives/use-cache.md)
4. **`revalidateTag(tag, profile)` requires a second argument** (e.g. `'max'`). **`updateTag(tag)`** (Server Actions only) gives immediate read-your-own-writes expiry. **`refresh()`** refreshes the client router. `fetch()` and GET route handlers are NOT cached by default. (version-16.md, functions/updateTag.md)
5. **Cached scopes can't touch runtime APIs** — extract `cookies()`/`headers()`/session outside the `'use cache'` boundary and pass values as (serializable) arguments; cache keys include arguments.
6. **Turbopack is the default** for dev and build; `turbopack` is a top-level config key. React 19.2; React Compiler stable opt-in (`reactCompiler: true`); `useFormState` → `useActionState`.
7. **`forbidden()` / `unauthorized()`** helpers + `forbidden.tsx` / `unauthorized.tsx` file conventions exist behind `experimental.authInterrupts: true` (canary). (functions/forbidden.md)
8. **Server Actions** (`'use server'`) are the mutation primitive; they are publicly reachable via POST — every action must do its own authz. `experimental.serverActions.bodySizeLimit` configurable. Auth guide recommends a Data Access Layer (DAL): verify session in the DAL, not just in proxy; proxy is only for optimistic redirect checks. (guides/authentication.md)
9. **Parallel route slots require explicit `default.tsx`** (build fails otherwise).
10. **Image config hardening**: `remotePatterns` (not `domains`), `minimumCacheTTL` default 4h, `qualities: [75]` default, `dangerouslyAllowLocalIP` gate, max 3 redirects.
11. **Removed**: AMP, `next lint` (use ESLint CLI flat config), `serverRuntimeConfig`/`publicRuntimeConfig` (use env vars + `connection()` for runtime reads). `next build` no longer lints. Build "First Load JS" metrics removed.
12. **`next dev` outputs to `.next/dev`** — dev and build can run concurrently.
13. **No PWA/service-worker guide exists in these docs.** Offline/PWA must be designed on standard web platform APIs (manifest, service worker, Cache Storage, IndexedDB, Background Sync, Web Push) and third-party tooling (e.g. Serwist). Nothing framework-specific to rely on.
14. **Route Handlers** (`route.ts`): Web Request/Response, dynamic by default; with cacheComponents a GET may prerender only if it touches no runtime data; `'use cache'` cannot appear directly in the handler body — extract to a helper function.
15. **`typedRoutes: true`** for type-safe links; `output: 'standalone'` available; `instrumentation.ts` for OpenTelemetry; `after()` for post-response work; `connection()` forces request-time evaluation.
16. Node.js 20.9+, TS 5.1+. ESLint flat config default.

## Terminology to use in all architecture docs

- Say **proxy.ts / proxy**, never middleware.ts (call it "proxy (formerly middleware)" once on first use).
- Say **`'use cache'` + `cacheLife` + `cacheTag` / `revalidateTag(tag, 'max')` / `updateTag`** for caching/invalidation.
- Mutations = **Server Actions**; reads for RSC = direct DAL calls; client interactivity/data = **Route Handlers + React Query** where appropriate (and for the offline sync endpoints, Route Handlers are the natural fit since they're plain HTTP).
- Cite `next.config.ts` keys exactly: `cacheComponents`, `cacheLife`, `turbopack`, `typedRoutes`, `experimental.authInterrupts`, `experimental.serverActions.bodySizeLimit`, `images.remotePatterns`.
