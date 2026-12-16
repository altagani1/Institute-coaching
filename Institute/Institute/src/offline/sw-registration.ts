/**
 * Service-worker registration + update detection (05 §1.3/§6.1, binding).
 *
 * - Production-only: `next dev` NEVER registers a SW (a stale SW during
 *   development is a notorious time sink). Local SW testing uses
 *   `npm run preview` (= build + start); `NEXT_PUBLIC_SW_DEV=1` is the
 *   explicit localhost opt-in escape hatch.
 * - `updateViaCache: 'none'`: the browser always revalidates sw.js bytes
 *   against the server — the update gate depends on it.
 * - New bytes install and WAIT (sw.ts has `skipWaiting: false`). This module
 *   only DETECTS the waiting worker and reports it; the update toast
 *   (src/components/service-worker-manager.tsx) owns the user-prompted
 *   flush → SKIP_WAITING → controllerchange → reload sequence.
 * - Update checks: on registration (implicit), on `visibilitychange` →
 *   visible, and every 60 minutes (05 §6.1).
 *
 * React-free by design so it stays unit-testable and importable from the SW
 * manager component without pulling component code into `src/offline`.
 */

export const SW_URL = "/sw.js";
export const SW_UPDATE_INTERVAL_MS = 60 * 60_000;

/** sessionStorage marker: "this reload was an SW update activation". */
export const SW_UPDATED_FLAG = "ierp:sw-updated";

/** Production always; dev only with the explicit env opt-in (05 §1.3). */
export function shouldRegisterServiceWorker(): boolean {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return false;
  }
  return (
    process.env.NODE_ENV === "production" ||
    process.env.NEXT_PUBLIC_SW_DEV === "1"
  );
}

export interface ServiceWorkerHandle {
  registration: ServiceWorkerRegistration;
  /** Detach the visibility listener and the periodic update timer. */
  dispose(): void;
}

export interface RegisterServiceWorkerOptions {
  /** Called (possibly more than once) when a new worker is installed and waiting. */
  onWaiting: (waiting: ServiceWorker) => void;
  /**
   * Called when the active controller changes (the waiting worker took
   * over). The manager sets {@link SW_UPDATED_FLAG} and reloads here.
   */
  onControllerChange: () => void;
}

/**
 * Register `/sw.js` and wire update detection. Resolves `undefined` when the
 * environment must not register (SSR, dev without opt-in, no SW support) or
 * when registration fails (offline first paint of a never-installed app —
 * non-fatal, the next online boot retries).
 */
export async function registerServiceWorker(
  options: RegisterServiceWorkerOptions,
): Promise<ServiceWorkerHandle | undefined> {
  if (!shouldRegisterServiceWorker()) return undefined;

  // Captured BEFORE registering: `clientsClaim` makes the FIRST install fire
  // `controllerchange` too (null → new SW). Only a change from an EXISTING
  // controller is an update takeover worth reloading for.
  const hadController = navigator.serviceWorker.controller !== null;

  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register(SW_URL, {
      scope: "/",
      updateViaCache: "none",
    });
  } catch {
    return undefined;
  }

  // A worker may already be parked from a previous session.
  if (registration.waiting !== null && registration.active !== null) {
    options.onWaiting(registration.waiting);
  }

  registration.addEventListener("updatefound", () => {
    const installing = registration.installing;
    if (installing === null) return;
    installing.addEventListener("statechange", () => {
      // `installed` + an existing controller = an UPDATE waiting (a first
      // install has no controller and activates immediately — no prompt).
      if (
        installing.state === "installed" &&
        navigator.serviceWorker.controller !== null &&
        registration.waiting !== null
      ) {
        options.onWaiting(registration.waiting);
      }
    });
  });

  const onControllerChange = (): void => {
    if (hadController) options.onControllerChange();
  };
  navigator.serviceWorker.addEventListener(
    "controllerchange",
    onControllerChange,
  );

  const checkForUpdate = (): void => {
    void registration.update().catch(() => undefined);
  };
  const onVisibility = (): void => {
    if (document.visibilityState === "visible") checkForUpdate();
  };
  document.addEventListener("visibilitychange", onVisibility);
  const timer = setInterval(checkForUpdate, SW_UPDATE_INTERVAL_MS);

  return {
    registration,
    dispose() {
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(timer);
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        onControllerChange,
      );
    },
  };
}

/** Post the activation message to the waiting worker (05 §6.1 step 2). */
export function activateWaitingWorker(waiting: ServiceWorker): void {
  waiting.postMessage({ type: "SKIP_WAITING" });
}

/** Mark the imminent reload as an update activation (read after boot). */
export function markUpdateActivated(): void {
  try {
    sessionStorage.setItem(SW_UPDATED_FLAG, "1");
  } catch {
    // Storage unavailable — the boot sync run clears the 426 gate anyway.
  }
}

/** Consume the update marker; `true` exactly once after an update reload. */
export function consumeUpdateActivatedFlag(): boolean {
  try {
    if (sessionStorage.getItem(SW_UPDATED_FLAG) === "1") {
      sessionStorage.removeItem(SW_UPDATED_FLAG);
      return true;
    }
  } catch {
    // Ignore — same rationale as markUpdateActivated.
  }
  return false;
}
