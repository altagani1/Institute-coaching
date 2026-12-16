"use client";

import * as React from "react";

import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext, useSyncStatus } from "@/offline/use-sync";

/**
 * Dashboard client hooks (07 §6.2): the widget-boundary contract. Each
 * widget hydrates with the server-cached value; when the device is OFFLINE
 * it recomputes the same DTO from the Dexie mirror (mirror-compute.ts) and
 * wears the "as of last sync HH:mm" badge. When online, the server value
 * stands — `'use cache'` freshness is governed by tags + `cacheLife`, and
 * post-sync `revalidateTag` (push route) keeps it honest after replays.
 */

export interface WidgetMode {
  /** True ⇒ render the mirror recompute (offline with a mounted engine). */
  mirror: boolean;
  /** `HH:mm` of the last full sync — the badge text (null = never synced). */
  asOfLabel: string | null;
}

const timeFormatter = new Intl.DateTimeFormat("en-PK", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function useWidgetMode(): WidgetMode {
  const { available, engine } = useSyncStatus();
  const mirror = available && !engine.online;
  let asOfLabel: string | null = null;
  if (engine.lastSyncAt !== undefined) {
    const at = Date.parse(engine.lastSyncAt);
    if (!Number.isNaN(at)) asOfLabel = timeFormatter.format(at);
  }
  return { mirror, asOfLabel };
}

/**
 * Live mirror recompute, evaluated only while `enabled` (widgets do not pay
 * for Dexie scans while the server value is authoritative). `undefined`
 * while loading or outside a sync scope — callers keep the server value.
 */
export function useMirrorValue<T>(
  enabled: boolean,
  querier: (db: OfflineDb) => Promise<T> | T,
  deps: readonly unknown[],
): T | undefined {
  const ctx = useSyncContext();
  const db = ctx?.db ?? null;
  return useLiveData(
    () => (enabled && db !== null ? querier(db) : undefined),
    [enabled, db?.name, ...deps],
  );
}

/** The mounted offline scope's database, or `null` (SSR / no engine). */
export function useDashboardDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

/**
 * Client-side quick-action gate (offline permission catalog, ADR-5): the
 * server already filtered by role; this exists for symmetry with other
 * modules' `useCan` and future per-user narrowing.
 */
export function useStableNow(): string {
  // One ISO instant per mount — keeps announcement expiry filtering
  // referentially stable across live-query re-runs.
  const [now] = React.useState(() => new Date().toISOString());
  return now;
}
