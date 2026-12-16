"use client";

import * as React from "react";

import { UpdateToast } from "@/components/update-toast";
import {
  activateWaitingWorker,
  consumeUpdateActivatedFlag,
  markUpdateActivated,
  registerServiceWorker,
  type ServiceWorkerHandle,
} from "@/offline/sw-registration";
import { warmupShell } from "@/offline/shell/warmup";
import { CLIENT_BUILD } from "@/offline/sync-client";
import { useSyncContext } from "@/offline/use-sync";
import { useUiStore } from "@/stores/ui-store";

/** Delay before the shell warmup (stay off the boot critical path). */
const WARMUP_DELAY_MS = 4_000;

/**
 * SW lifecycle wiring (05 §1.3/§6.1), mounted once inside `SyncProvider`
 * (providers.tsx) so it can reach the sync engine:
 *
 * - registers `/sw.js` (production only; `NEXT_PUBLIC_SW_DEV=1` opt-in),
 *   `updateViaCache: 'none'`, update checks on visibility + hourly;
 * - a WAITING worker raises `ui-store.swUpdateReady` → <UpdateToast />;
 *   accepting runs: outbox flush attempt (online) → `SKIP_WAITING` →
 *   `controllerchange` → reload (05 §6.1's exact order — never mid-queue);
 * - after an update reload, nudges `syncNow()`: the engine's boot run
 *   re-evaluates the persisted 426 `upgradeRequired` gate and clears it now
 *   that the new build satisfies it (sync-client runPhases step 1), then
 *   pushes the frozen queue;
 * - warms the offline shell's chunk graph once per build (warmup.ts) so the
 *   `/shell` fallback works even for routes never visited online.
 */
export function ServiceWorkerManager() {
  const ctx = useSyncContext();
  const setSwUpdateReady = useUiStore((s) => s.setSwUpdateReady);

  const clientRef = React.useRef(ctx?.client);
  React.useEffect(() => {
    clientRef.current = ctx?.client;
  }, [ctx]);
  const waitingRef = React.useRef<ServiceWorker | null>(null);
  const reloadingRef = React.useRef(false);

  // ---- registration (once per mount) ---------------------------------------
  React.useEffect(() => {
    let disposed = false;
    let handle: ServiceWorkerHandle | undefined;
    let warmupTimer: ReturnType<typeof setTimeout> | undefined;

    void registerServiceWorker({
      onWaiting: (waiting) => {
        waitingRef.current = waiting;
        setSwUpdateReady(true);
      },
      onControllerChange: () => {
        // The waiting worker took over (user accepted, or another tab did).
        // Reload exactly once into the new build (05 §6.1 step 3).
        if (reloadingRef.current) return;
        reloadingRef.current = true;
        markUpdateActivated();
        window.location.reload();
      },
    }).then((registered) => {
      if (disposed) {
        registered?.dispose();
        return;
      }
      handle = registered;
      if (registered !== undefined && navigator.onLine) {
        warmupTimer = setTimeout(() => {
          void warmupShell(CLIENT_BUILD);
        }, WARMUP_DELAY_MS);
      }
    });

    return () => {
      disposed = true;
      if (warmupTimer !== undefined) clearTimeout(warmupTimer);
      handle?.dispose();
    };
  }, [setSwUpdateReady]);

  // ---- post-update nudge (once, when the engine scope is mounted) -----------
  const nudgedRef = React.useRef(false);
  React.useEffect(() => {
    if (nudgedRef.current || ctx === null) return;
    if (consumeUpdateActivatedFlag()) {
      nudgedRef.current = true;
      // Clears the persisted 426 'blocked' state (now satisfied) and pushes
      // the queue frozen behind it.
      void ctx.client.syncNow();
    }
  }, [ctx]);

  // ---- accept handler (the toast's Reload action) ---------------------------
  const reload = React.useCallback(() => {
    const waiting = waitingRef.current;
    if (waiting === null) return;
    void (async () => {
      // 05 §6.1 step 1: attempt an outbox flush while still on the old build.
      if (navigator.onLine) {
        await clientRef.current?.flushNow().catch(() => undefined);
      }
      activateWaitingWorker(waiting); // step 2 — controllerchange reloads (step 3)
    })();
  }, []);

  return <UpdateToast onReload={reload} />;
}
