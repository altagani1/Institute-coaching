"use client";

import * as React from "react";
import { toast } from "sonner";

import { useUiStore } from "@/stores/ui-store";

const UPDATE_TOAST_ID = "sw-update";

/**
 * The SW update toast (05 §6.1, binding): non-blocking, user-prompted —
 * NEVER auto-activated. Shown when a new service worker is installed and
 * waiting (`ui-store.swUpdateReady`, set by <ServiceWorkerManager />); the
 * action runs the flush → SKIP_WAITING sequence, and the resulting
 * `controllerchange` reloads into the new build.
 */
export function UpdateToast({ onReload }: { onReload: () => void }) {
  const ready = useUiStore((s) => s.swUpdateReady);

  React.useEffect(() => {
    if (!ready) return;
    toast.info("A new version is ready", {
      id: UPDATE_TOAST_ID, // stable id: re-renders update, never stack
      duration: Number.POSITIVE_INFINITY,
      description: "Reload to finish updating — unsynced work is kept.",
      action: {
        label: "Reload",
        onClick: () => onReload(),
      },
    });
  }, [ready, onReload]);

  return null;
}
