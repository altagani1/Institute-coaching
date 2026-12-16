"use client";

import * as React from "react";

/**
 * Best-effort connectivity (06 §9): `navigator.onLine` + the browser
 * online/offline events. Used to pre-disable online-only affordances
 * (structure deletes, timetable edits, exports) with a "Requires connection"
 * tooltip — the server remains the enforcement point. `navigator.onLine`
 * lies on captive portals; online-only Server Actions still fail gracefully
 * through the ADR-9 envelope when it does.
 */
export function useOnlineStatus(): boolean {
  const subscribe = React.useCallback((onStoreChange: () => void) => {
    window.addEventListener("online", onStoreChange);
    window.addEventListener("offline", onStoreChange);
    return () => {
      window.removeEventListener("online", onStoreChange);
      window.removeEventListener("offline", onStoreChange);
    };
  }, []);
  return React.useSyncExternalStore(
    subscribe,
    () => navigator.onLine !== false,
    () => true,
  );
}
