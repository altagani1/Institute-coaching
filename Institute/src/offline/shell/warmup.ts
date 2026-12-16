import { SHELL_ROUTES } from "@/offline/shell/route-map";

/**
 * Shell warmup (05 §1.4 support): the SW precaches the `/shell` DOCUMENT,
 * but its JS chunks (and each offline screen's lazy chunk) live under
 * `/_next/static/**`, which is runtime-cached (CacheFirst) only once
 * fetched. A device that never opened `/shell` online would otherwise boot
 * an offline shell whose scripts 404 from cache.
 *
 * So, once per SW build (post-registration, online, off the critical path):
 *   1. fetch `/shell` (served from the precache) and fetch every
 *      `/_next/static/...` URL its HTML references — the shell's own chunks
 *      land in the `static-assets` cache;
 *   2. call every route-map entry's `load()` — the module runtime fetches
 *      each offline screen's chunk graph through the SW, caching it.
 *
 * Failures are non-fatal and unmarked, so the next boot retries.
 */

export const SHELL_WARMUP_KEY = "ierp:shell-warmup";

const STATIC_ASSET_RE = /\/_next\/static\/[^"'\\\s>]+/g;

function warmedBuild(): string | null {
  try {
    return localStorage.getItem(SHELL_WARMUP_KEY);
  } catch {
    return null;
  }
}

function markWarmed(build: string): void {
  try {
    localStorage.setItem(SHELL_WARMUP_KEY, build);
  } catch {
    // Storage unavailable — warmup will simply re-run next boot.
  }
}

/** Idempotent per build id; safe to call on every boot. */
export async function warmupShell(build: string): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (warmedBuild() === build) return false;

  try {
    // 1. The shell document + the static assets its HTML references.
    const response = await fetch("/shell");
    if (!response.ok) return false;
    const html = await response.text();
    const assets = [...new Set(html.match(STATIC_ASSET_RE) ?? [])];
    await Promise.allSettled(assets.map((url) => fetch(url)));

    // 2. Every offline screen's lazy chunk graph.
    const loads = await Promise.allSettled(
      SHELL_ROUTES.map((entry) => entry.load()),
    );
    if (loads.some((result) => result.status === "rejected")) return false;

    markWarmed(build);
    return true;
  } catch {
    return false;
  }
}
