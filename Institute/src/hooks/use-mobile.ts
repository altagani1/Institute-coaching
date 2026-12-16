import * as React from "react"

const MOBILE_BREAKPOINT = 768

// @modified: rewritten over useSyncExternalStore — upstream's setState-inside-
// useEffect pattern violates react-hooks/set-state-in-effect (react-hooks v6).
// Semantics unchanged: false during SSR/first paint, then live media query.
function subscribe(onStoreChange: () => void): () => void {
  const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
  mql.addEventListener("change", onStoreChange)
  return () => mql.removeEventListener("change", onStoreChange)
}

function getSnapshot(): boolean {
  return window.innerWidth < MOBILE_BREAKPOINT
}

function getServerSnapshot(): boolean {
  return false
}

export function useIsMobile() {
  return React.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
