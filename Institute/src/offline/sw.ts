import {
  CacheFirst,
  CacheableResponsePlugin,
  ExpirationPlugin,
  NetworkFirst,
  NetworkOnly,
  Serwist,
  StaleWhileRevalidate,
  type PrecacheEntry,
  type RuntimeCaching,
  type SerwistGlobalConfig,
} from "serwist";

/**
 * Service worker source (05 §1.3/§1.5, sync-decision §8) — bundled by
 * `scripts/build-sw.mjs` (esbuild → `public/sw.js`, then `@serwist/build`
 * `injectManifest` fills `self.__SW_MANIFEST`). Never served from `next dev`;
 * registration is production-only (src/offline/sw-registration.ts).
 *
 * ## Caching contract (05 §1.5, binding)
 *
 * | Asset class                  | Strategy                                   |
 * |------------------------------|--------------------------------------------|
 * | `/shell` + `public/` assets  | Precache (`/shell` revision = SW_BUILD)    |
 * | Navigations (HTML)           | NetworkFirst 3 s → precached `/shell`      |
 * | RSC payloads                 | NetworkOnly — NEVER cached                 |
 * | `/api/v1/sync/*`             | BYPASS — no route matches, ever            |
 * | Other `/api/*`               | NetworkOnly — responses NEVER cached       |
 * | `/_next/static/**` (+fonts)  | CacheFirst, 250 entries, 1 y               |
 * | `/_next/image*`, images      | StaleWhileRevalidate, 150 entries, 30 d    |
 * | Server Actions (POST)        | Not intercepted (GET-only routes)          |
 *
 * ## Offline navigation (05 §1.4)
 *
 * Offline soft navigations fail their RSC fetch; Next's documented
 * degradation is a full browser navigation, which lands here as a
 * `request.mode === 'navigate'` fetch. NetworkFirst times out/fails offline
 * and the PrecacheFallbackPlugin serves the precached `/shell` document,
 * whose client route-map (src/offline/shell/route-map.ts) reads
 * `location.pathname` and renders the matching offline screen from Dexie.
 *
 * ## Update flow (05 §6.1)
 *
 * `skipWaiting: false` — new bytes install and WAIT. Serwist itself listens
 * for `{type: 'SKIP_WAITING'}` (posted by the update toast after an outbox
 * flush attempt); we keep an explicit listener below as well so the contract
 * is visible in this file. `clientsClaim: true` + `cleanupOutdatedCaches`
 * cover the activate step (claim clients, drop old precaches).
 */

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    /** Injected by `@serwist/build` `injectManifest` (scripts/build-sw.mjs). */
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

/** Build id — `define`d by scripts/build-sw.mjs (= `clientBuild`, 05 §6.2). */
declare const SW_BUILD: string;
/** Dexie schema version — `define`d from db.ts CLIENT_SCHEMA_VERSION. */
declare const LOCAL_SCHEMA_VERSION: number;

/** The precached offline shell document (05 §1.4). */
export const SHELL_URL = "/shell";

/* -------------------------------------------------------------------------- *
 * URL classification
 * -------------------------------------------------------------------------- */

/**
 * THE single most important line in this file (sync-decision §8, 05 §1.3):
 * `/api/v1/sync/*` is bypassed entirely — every matcher below early-returns
 * for it, so no route ever matches and the request falls through to the
 * network untouched. A stale SW can never mangle, cache, or replay sync
 * traffic, and the kill switch stays reachable even when the SW is broken.
 */
export function isSyncRequest(url: URL): boolean {
  return url.pathname.startsWith("/api/v1/sync/");
}

function isApiRequest(url: URL): boolean {
  return url.pathname.startsWith("/api/");
}

/** RSC payload fetches: `_rsc` search param or the `RSC: 1` header. */
function isRscRequest(url: URL, request: Request): boolean {
  return url.searchParams.has("_rsc") || request.headers.get("RSC") === "1";
}

/* -------------------------------------------------------------------------- *
 * Runtime caching (order matters: first matching route wins)
 * -------------------------------------------------------------------------- */

const runtimeCaching: RuntimeCaching[] = [
  // RSC payloads: auth-scoped, per-session content — NetworkOnly, never
  // cached (cross-user leakage risk on shared reception devices, 05 §1.5).
  // Offline failure degrades to a document navigation → shell (05 §1.4).
  {
    matcher: ({ url, request, sameOrigin }) =>
      sameOrigin && !isSyncRequest(url) && isRscRequest(url, request),
    handler: new NetworkOnly(),
  },
  // All other API GETs (exports, webhooks): NetworkOnly — API responses are
  // NEVER cached. Online-only features fail fast offline with a network
  // error the UI expects. (POSTs — sync, Server Actions — never match: all
  // routes here are GET-only.)
  {
    matcher: ({ url, sameOrigin }) =>
      sameOrigin && !isSyncRequest(url) && isApiRequest(url),
    handler: new NetworkOnly(),
  },
  // Navigations: NetworkFirst with the 3 s flaky-2G compromise (05 §1.5) —
  // fast offline boot without hijacking healthy online loads. Cache bounded
  // to ONE entry (fallback only); offline miss → precached /shell via the
  // `fallbacks` option below. Navigation preload keeps SW boot off the
  // critical path.
  {
    matcher: ({ url, request, sameOrigin }) =>
      sameOrigin &&
      !isSyncRequest(url) &&
      !isApiRequest(url) &&
      request.mode === "navigate",
    handler: new NetworkFirst({
      cacheName: "pages",
      networkTimeoutSeconds: 3,
      plugins: [
        new CacheableResponsePlugin({ statuses: [200] }),
        new ExpirationPlugin({ maxEntries: 1 }),
      ],
    }),
  },
  // Hashed build assets (incl. next/font self-hosted font files): immutable
  // by content hash — CacheFirst, self-healing across deploys without
  // build-time enumeration.
  {
    matcher: ({ url, sameOrigin }) =>
      sameOrigin && url.pathname.startsWith("/_next/static/"),
    handler: new CacheFirst({
      cacheName: "static-assets",
      plugins: [
        new CacheableResponsePlugin({ statuses: [200] }),
        new ExpirationPlugin({
          maxEntries: 250,
          maxAgeSeconds: 365 * 24 * 60 * 60,
        }),
      ],
    }),
  },
  // Optimized/public images and fonts (student photos are viewed-then-cached,
  // never bulk-replicated — 05 §2.4): StaleWhileRevalidate, small budget.
  {
    matcher: ({ url, request, sameOrigin }) =>
      sameOrigin &&
      !isSyncRequest(url) &&
      !isApiRequest(url) &&
      (url.pathname.startsWith("/_next/image") ||
        request.destination === "image" ||
        request.destination === "font"),
    handler: new StaleWhileRevalidate({
      cacheName: "images",
      plugins: [
        new CacheableResponsePlugin({ statuses: [200] }),
        new ExpirationPlugin({
          maxEntries: 150,
          maxAgeSeconds: 30 * 24 * 60 * 60,
        }),
      ],
    }),
  },
];

/* -------------------------------------------------------------------------- *
 * Serwist bootstrap
 * -------------------------------------------------------------------------- */

const serwist = new Serwist({
  // /shell rides in via additionalPrecacheEntries (revision = SW_BUILD);
  // public/ assets carry content-hash revisions (scripts/build-sw.mjs).
  precacheEntries: self.__SW_MANIFEST,
  precacheOptions: {
    cleanupOutdatedCaches: true, // activate → drop old precaches
    concurrency: 10,
    // NOTE: deliberately NOT navigateFallback — that would serve the shell
    // for EVERY navigation, even online. The NetworkFirst route above owns
    // navigations; the fallback below only fires when it errors (offline).
  },
  // 05 §6.1 (binding): user-prompted activation — never auto-skipWaiting.
  // With `skipWaiting: false`, Serwist installs a message listener that
  // calls self.skipWaiting() on {type: 'SKIP_WAITING'}.
  skipWaiting: false,
  clientsClaim: true, // activate → clients.claim()
  navigationPreload: true,
  runtimeCaching,
  fallbacks: {
    entries: [
      {
        url: SHELL_URL,
        matcher: ({ request }) => request.mode === "navigate",
      },
    ],
  },
  disableDevLogs: true,
});

serwist.addEventListeners();

/* -------------------------------------------------------------------------- *
 * Update messages (05 §6.1)
 * -------------------------------------------------------------------------- */

interface SwMessage {
  type?: string;
}

// Explicit SKIP_WAITING listener (idempotent with Serwist's own): the update
// toast posts this AFTER attempting an outbox flush; activation then fires
// `controllerchange` in every client, which reloads into the new build. The
// post-reload boot sync run re-evaluates the persisted 426 gate and clears
// `sync_state.upgradeRequired` once the new build satisfies it (sync-client
// runPhases step 1).
self.addEventListener("message", (event: ExtendableMessageEvent) => {
  const data = event.data as SwMessage | null;
  if (data?.type === "SKIP_WAITING") {
    void self.skipWaiting();
  } else if (data?.type === "GET_VERSION") {
    // Debug/E2E affordance: report the embedded build constants.
    event.source?.postMessage({
      type: "VERSION",
      swBuild: SW_BUILD,
      schemaVersion: LOCAL_SCHEMA_VERSION,
    });
  }
});

/* -------------------------------------------------------------------------- *
 * Web Push display handlers (09 §4.2 client half)
 * -------------------------------------------------------------------------- */

/** Wire payload sent by the push channel (notifications/channels/push.ts). */
interface PushPayload {
  notificationId?: string;
  title?: string;
  body?: string | null;
  tag?: string | null;
  data?: { url?: unknown } | null;
}

function parsePushPayload(event: PushEvent): PushPayload {
  try {
    return (event.data?.json() as PushPayload | null) ?? {};
  } catch {
    return {};
  }
}

self.addEventListener("push", (event: PushEvent) => {
  const payload = parsePushPayload(event);
  const title = payload.title ?? "Institute ERP";
  const options: NotificationOptions = {
    body: payload.body ?? undefined,
    tag: payload.tag ?? undefined,
    data: payload.data ?? {},
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

/** Internal app paths only — same rule as `notificationDeepLink` (hooks.ts). */
function clickTargetUrl(data: unknown): string {
  if (typeof data === "object" && data !== null && "url" in data) {
    const url: unknown = data.url;
    if (typeof url === "string" && url.startsWith("/")) return url;
  }
  return "/notifications";
}

self.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();
  const target = clickTargetUrl(event.notification.data);
  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Prefer an existing window: focus it and navigate to the target.
      for (const client of clientList) {
        if ("focus" in client) {
          await client.focus();
          if ("navigate" in client) {
            await client.navigate(target).catch(() => undefined);
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
