"use client";

// One-time registration bootstrap: every feature's `mutations.offline.ts`
// (mutation types, master-table whitelist, ack appliers) is registered
// before the engine below hydrates. Modules contribute there, not here.
import "@/offline/bootstrap-registrations";

import * as React from "react";
import { useSession } from "next-auth/react";
import type { Role } from "@/lib/permissions";
import { getSyncState, openOfflineDb, type DeadOutboxEntry, type OfflineDb, type OutboxEntry } from "@/offline/db";
import { writeLastScope } from "@/offline/last-scope";
import {
  discardDeadLetter,
  outboxCounts,
  requeueDeadLetterAsNew,
  type OutboxCounts,
} from "@/offline/outbox";
import { useLiveData, useLiveDataWithDefault, type RecordSyncStatus } from "@/offline/read";
import { getOfflineSession, snapshotSession } from "@/offline/session-cache";
import {
  getSyncClient,
  type SyncClient,
  type SyncEngineSnapshot,
} from "@/offline/sync-client";

/**
 * React surface of the sync engine (05 §5.4, 06 §9): the provider mounts
 * exactly one engine per authenticated (institute, user) scope, and the
 * hooks read LIVE state — engine snapshot via `useSyncExternalStore`, queue
 * membership via Dexie `liveQuery` — so the topbar pill and per-record
 * badges re-render on every sync transition without polling.
 *
 * Sync status is deliberately NOT in zustand (06 §6.3): Dexie
 * `sync_state`/outbox counts + the engine snapshot are the owners.
 */

/* -------------------------------------------------------------------------- *
 * Context + provider
 * -------------------------------------------------------------------------- */

export interface SyncContextValue {
  db: OfflineDb;
  client: SyncClient;
}

const SyncContext = React.createContext<SyncContextValue | null>(null);

/** The mounted engine scope, or `null` outside an offline-capable session. */
export function useSyncContext(): SyncContextValue | null {
  return React.useContext(SyncContext);
}

/**
 * Mounts an ALREADY-RESOLVED engine scope (05 §1.4): the offline `/shell`
 * document has no server session (next-auth's fetch fails offline), so the
 * shell router resolves the scope from `last-scope` + the Dexie
 * `session_cache` snapshot and provides it here — every feature screen then
 * reads the same `useSyncContext()` it uses online.
 */
export function SyncScopeProvider({
  value,
  children,
}: {
  value: SyncContextValue;
  children: React.ReactNode;
}) {
  return React.createElement(SyncContext.Provider, { value }, children);
}

/**
 * The offline session snapshot's role (05 §7): the fallback identity for
 * client permission gates when the network session is unavailable (offline
 * shell boot). `undefined` while loading or outside a sync scope.
 */
export function useOfflineRole(): Role | undefined {
  const ctx = React.useContext(SyncContext);
  const session = useLiveData(
    () => (ctx === null ? undefined : getOfflineSession(ctx.db)),
    [ctx?.db.name],
  );
  return session?.role;
}

/**
 * Mounts the sync engine for the authenticated institute session
 * (providers.tsx, inside `SessionProvider`). The engine only runs for
 * tenant-scoped, non-impersonated sessions:
 *
 * - super_admin has no tenant buckets (sync-decision §5) and platform
 *   impersonation is an audited ONLINE surface — registering the admin's
 *   browser as a tenant device would be wrong on both counts;
 * - `mustChangePassword` sessions are mid-interrupt.
 *
 * On every session refresh (the `SessionProvider` 4-minute poll rotates the
 * refresh token) the offline `session_cache` snapshot is renewed, restarting
 * the 14-day grace window (sync-decision §7). Server rendering yields the
 * bare children — the engine is a browser-only construct.
 */
export function SyncProvider({ children }: { children: React.ReactNode }) {
  const { data: session, status } = useSession();

  const user = session?.user;
  const eligible =
    status === "authenticated" &&
    user !== undefined &&
    typeof user.id === "string" &&
    user.id.length > 0 &&
    user.instituteId !== null &&
    user.instituteId !== undefined &&
    user.role !== "super_admin" &&
    !user.mustChangePassword &&
    user.onBehalfOf === undefined;

  const userId = eligible ? user.id : undefined;
  const instituteId = eligible ? (user.instituteId ?? undefined) : undefined;
  const instituteName = eligible ? (user.instituteName ?? null) : null;
  const role = eligible ? user.role : undefined;
  const sessionId = eligible ? user.sessionId : undefined;
  const permissionsVersion = eligible ? user.permissionsVersion : undefined;
  const accessExpiresAt = session?.accessExpiresAt;

  // Resolve the engine scope. openOfflineDb/getSyncClient are cached
  // per-name singletons, so this is referentially stable per (institute,
  // user) and safe to compute during render; the browser guard keeps server
  // rendering inert (the engine is a browser-only construct).
  const value = React.useMemo<SyncContextValue | null>(() => {
    if (
      userId === undefined ||
      instituteId === undefined ||
      typeof window === "undefined" ||
      typeof indexedDB === "undefined"
    ) {
      return null;
    }
    const db = openOfflineDb({ instituteId, userId });
    return { db, client: getSyncClient(db) };
  }, [userId, instituteId]);

  // Run the engine while the scope is mounted.
  React.useEffect(() => {
    if (value === null) return;
    let cancelled = false;
    void value.client
      .hydrate()
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) value.client.start();
      });
    return () => {
      cancelled = true;
      value.client.stop();
    };
  }, [value]);

  // Renew the offline session snapshot on login and every token refresh
  // (keyed on accessExpiresAt — it advances with each rotation).
  React.useEffect(() => {
    if (
      value === null ||
      userId === undefined ||
      instituteId === undefined ||
      role === undefined ||
      permissionsVersion === undefined
    ) {
      return;
    }
    // The offline /shell document boots without a server session; persist
    // the scope it should open (05 §1.4, src/offline/last-scope.ts).
    writeLastScope({ instituteId, userId, instituteName });
    void (async () => {
      const scopeVersion = (await getSyncState(value.db, "scopeVersion")) ?? 1;
      await snapshotSession(value.db, {
        userId,
        instituteId,
        role,
        permissionsVersion,
        scopeVersion,
        ...(sessionId === undefined ? {} : { sessionId }),
      });
    })().catch(() => undefined);
  }, [
    value,
    userId,
    instituteId,
    instituteName,
    role,
    sessionId,
    permissionsVersion,
    accessExpiresAt,
  ]);

  return React.createElement(SyncContext.Provider, { value }, children);
}

/* -------------------------------------------------------------------------- *
 * useSyncStatus — the global badge/banner feed (05 §5.4, 06 §9)
 * -------------------------------------------------------------------------- */

const ZERO_COUNTS: OutboxCounts = {
  pending: 0,
  inflight: 0,
  parked: 0,
  dead: 0,
};

const DEFAULT_ENGINE_SNAPSHOT: SyncEngineSnapshot = {
  state: "idle",
  online: true,
  lastSyncAt: undefined,
  nextAttemptAt: undefined,
  attempts: 0,
  killSwitch: "none",
  killSwitchMessage: undefined,
  upgrade: undefined,
  accessMode: "unknown",
  lastError: undefined,
};

const noopSubscribe = (): (() => void) => () => undefined;
const defaultSnapshot = (): SyncEngineSnapshot => DEFAULT_ENGINE_SNAPSHOT;

export interface SyncStatusInfo {
  /** `false` outside an offline-capable session (no engine mounted). */
  available: boolean;
  engine: SyncEngineSnapshot;
  counts: OutboxCounts;
  /** pending + inflight + parked — the "N unsynced" headline number. */
  queuedCount: number;
  /** Convenience mirror of `engine.accessMode === 'capture-only'`. */
  captureOnly: boolean;
  syncNow: () => void;
}

/**
 * Live global sync status: engine state machine + outbox counts. The badge
 * reports UNSYNCED WORK, not connectivity (05 §5.4 — a device can be online
 * with a wedged queue or offline with an empty one).
 */
export function useSyncStatus(): SyncStatusInfo {
  const ctx = React.useContext(SyncContext);
  const client = ctx?.client;

  const subscribe = React.useMemo(
    () => (client !== undefined ? client.subscribe : noopSubscribe),
    [client],
  );
  const getSnapshot = React.useMemo(
    () => (client !== undefined ? client.getSnapshot : defaultSnapshot),
    [client],
  );
  const engine = React.useSyncExternalStore(
    subscribe,
    getSnapshot,
    defaultSnapshot,
  );

  const counts = useLiveDataWithDefault(
    () => (ctx === null ? ZERO_COUNTS : outboxCounts(ctx.db)),
    [ctx?.db.name],
    ZERO_COUNTS,
  );

  const syncNow = React.useCallback(() => {
    void client?.syncNow();
  }, [client]);

  return {
    available: ctx !== null,
    engine,
    counts,
    queuedCount: counts.pending + counts.inflight + counts.parked,
    captureOnly: engine.accessMode === "capture-only",
    syncNow,
  };
}

/* -------------------------------------------------------------------------- *
 * useOutboxItem — per-record badge feed (05 §5.4)
 * -------------------------------------------------------------------------- */

export interface OutboxItemInfo {
  status: RecordSyncStatus;
  queued: OutboxEntry[];
  dead: DeadOutboxEntry[];
}

/**
 * Live queue membership for one entity (`*entityIds` index): drives the
 * per-record chip on list rows and detail headers. `undefined` while
 * loading or outside a sync scope. Note: `held` derivation additionally
 * needs the mirror row (`useRecordSyncStatus` in read.ts) — this hook covers
 * queue-side states.
 */
export function useOutboxItem(
  entityId: string | undefined,
): OutboxItemInfo | undefined {
  const ctx = React.useContext(SyncContext);
  return useLiveData(async () => {
    if (ctx === null || entityId === undefined) return undefined;
    const [queued, dead] = await Promise.all([
      ctx.db.outbox.where("entityIds").equals(entityId).toArray(),
      ctx.db.outbox_dead.where("entityIds").equals(entityId).toArray(),
    ]);
    const status: RecordSyncStatus =
      dead.length > 0
        ? "failed"
        : queued.some((entry) => entry.status === "parked")
          ? "parked"
          : queued.length > 0
            ? "pending"
            : "synced";
    return { status, queued, dead };
  }, [ctx?.db.name, entityId]);
}

/* -------------------------------------------------------------------------- *
 * useSyncQueue — the queue drawer feed (05 §5.4)
 * -------------------------------------------------------------------------- */

export interface SyncQueueInfo {
  /** FIFO queue (pending/inflight/parked), oldest first. */
  queued: OutboxEntry[];
  /** Dead letters with their error envelopes, full payloads preserved. */
  dead: DeadOutboxEntry[];
  /** Re-enqueue a dead letter as a NEW mutation (explicit re-capture). */
  retryDeadLetter: (mutationId: number) => Promise<void>;
  /** Discard a dead letter and release parked dependents. */
  discardDeadLetter: (mutationId: number) => Promise<void>;
}

export function useSyncQueue(limit = 50): SyncQueueInfo {
  const ctx = React.useContext(SyncContext);
  const data = useLiveDataWithDefault(
    async () => {
      if (ctx === null) {
        return { queued: [] as OutboxEntry[], dead: [] as DeadOutboxEntry[] };
      }
      const [queued, dead] = await Promise.all([
        ctx.db.outbox.orderBy(":id").limit(limit).toArray(),
        ctx.db.outbox_dead.orderBy(":id").limit(limit).toArray(),
      ]);
      return { queued, dead };
    },
    [ctx?.db.name, limit],
    { queued: [] as OutboxEntry[], dead: [] as DeadOutboxEntry[] },
  );

  const retry = React.useCallback(
    async (mutationId: number) => {
      if (ctx === null) return;
      await requeueDeadLetterAsNew(ctx.db, mutationId);
      void ctx.client.syncNow();
    },
    [ctx],
  );
  const discard = React.useCallback(
    async (mutationId: number) => {
      if (ctx === null) return;
      await discardDeadLetter(ctx.db, mutationId);
    },
    [ctx],
  );

  return {
    queued: data.queued,
    dead: data.dead,
    retryDeadLetter: retry,
    discardDeadLetter: discard,
  };
}
