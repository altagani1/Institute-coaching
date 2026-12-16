"use client";

import * as React from "react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { AppError, type ErrorEnvelope } from "@/lib/errors";
import { useSyncContext } from "@/offline/use-sync";
import {
  markAllNotificationsReadAction,
  markNotificationsReadAction,
} from "@/features/notifications/actions";
import { notificationKeys } from "@/features/notifications/keys";
import type { InboxPageDto } from "@/features/notifications/schemas";

/**
 * Client hooks for the bell + inbox (09 §4.1, 06 §6.2/§8.4): React Query
 * over `GET /api/v1/notifications`. The doc's ratified transport is POLLING,
 * not realtime — 60 s interval while the tab is visible, focus refetch, and
 * an explicit invalidation when the sync client completes a push/pull cycle
 * (the moment offline-created work may have produced notifications). The
 * schema needs zero changes if Realtime ever lands; only these hooks would
 * swap transports.
 */

export const BELL_POLL_INTERVAL_MS = 60_000;
export const BELL_LATEST_LIMIT = 8;
const INBOX_PAGE_SIZE = 20;

/* -------------------------------------------------------------------------- *
 * Fetch — GET Route Handler, ADR-9 envelope aware
 * -------------------------------------------------------------------------- */

async function fetchInboxPage(params: {
  limit: number;
  unread?: boolean;
  cursor?: string;
}): Promise<InboxPageDto> {
  const search = new URLSearchParams({ limit: String(params.limit) });
  if (params.unread === true) search.set("unread", "1");
  if (params.cursor !== undefined) search.set("cursor", params.cursor);
  const response = await fetch(`/api/v1/notifications?${search.toString()}`, {
    headers: { accept: "application/json" },
  });
  const payload = (await response.json().catch(() => undefined)) as
    | { data?: InboxPageDto }
    | ErrorEnvelope
    | undefined;
  if (!response.ok || payload === undefined || !("data" in payload)) {
    const error =
      payload !== undefined && "error" in payload ? payload.error : undefined;
    throw new AppError(
      error?.code ?? "INT_NETWORK",
      error?.message ?? "The request failed — check your connection.",
      response.status,
    );
  }
  return payload.data as InboxPageDto;
}

/* -------------------------------------------------------------------------- *
 * Tab visibility (poll only while visible — 09 §4.1)
 * -------------------------------------------------------------------------- */

function subscribeVisibility(onStoreChange: () => void): () => void {
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function useTabVisible(): boolean {
  return React.useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== "hidden",
    () => true,
  );
}

/* -------------------------------------------------------------------------- *
 * useBellPoll — the topbar bell feed
 * -------------------------------------------------------------------------- */

export interface UseBellPollOptions {
  /** Gate polling on an eligible tenant session / connectivity. */
  enabled?: boolean;
  /** Fire a subtle toast when the unread count rises between polls. */
  notifyOnNew?: boolean;
}

/**
 * Unread count + latest N for the bell. Polls every 60 s while the tab is
 * visible, refetches on window focus (override of the provider default),
 * and invalidates when the sync engine completes a cycle. When enabled with
 * `notifyOnNew`, a rising unread count between polls produces ONE quiet
 * sonner toast (no sounds, no pulse — 06 §8.4 calm policy).
 */
export function useBellPoll(options?: UseBellPollOptions) {
  const enabled = options?.enabled ?? true;
  const notifyOnNew = options?.notifyOnNew ?? false;
  const visible = useTabVisible();
  const queryClient = useQueryClient();
  const sync = useSyncContext();

  const query = useQuery({
    queryKey: notificationKeys.bell(),
    queryFn: () => fetchInboxPage({ limit: BELL_LATEST_LIMIT }),
    enabled,
    refetchInterval: visible ? BELL_POLL_INTERVAL_MS : false,
    // 09 §4.1 chose focus refetch for the bell; the provider default is off.
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });

  // Explicit invalidation when a push/pull cycle completes (09 §4.1): the
  // moment offline-created work may have produced notifications server-side.
  React.useEffect(() => {
    if (sync === null) return;
    let last = sync.client.getSnapshot().lastSyncAt;
    return sync.client.subscribe(() => {
      const next = sync.client.getSnapshot().lastSyncAt;
      if (next !== undefined && next !== last) {
        last = next;
        void queryClient.invalidateQueries({
          queryKey: notificationKeys.all,
        });
      }
    });
  }, [sync, queryClient]);

  // Poll-delta toast: previous count is remembered across refetches; the
  // first snapshot never toasts (a backlog is not "news").
  const data = query.data;
  const previousUnread = React.useRef<number | undefined>(undefined);
  React.useEffect(() => {
    if (data === undefined) return;
    const previous = previousUnread.current;
    previousUnread.current = data.unreadCount;
    if (!notifyOnNew || previous === undefined) return;
    const delta = data.unreadCount - previous;
    if (delta <= 0) return;
    const newest = data.items.find((item) => item.readAt === null);
    toast(
      delta === 1
        ? (newest?.title ?? "New notification")
        : `${delta} new notifications`,
      {
        description:
          delta === 1 && newest !== undefined
            ? truncate(newest.body, 90)
            : undefined,
        duration: 4000,
      },
    );
  }, [data, notifyOnNew]);

  return query;
}

/**
 * `document.title` unread suffix — "Dashboard · Institute ERP (3)". Applied
 * on count changes; a route navigation rewrites the title and the suffix
 * reappears on the next poll tick (good enough for a 60 s feed, and it keeps
 * this a plain effect instead of a title MutationObserver).
 */
export function useUnreadTitleSuffix(unreadCount: number | undefined): void {
  React.useEffect(() => {
    if (unreadCount === undefined) return;
    const base = document.title.replace(/ \(\d+\+?\)$/u, "");
    document.title =
      unreadCount > 0
        ? `${base} (${unreadCount > 99 ? "99+" : unreadCount})`
        : base;
  }, [unreadCount]);
}

/* -------------------------------------------------------------------------- *
 * useInboxFeed — /notifications infinite scroll (06 §7: feed semantics)
 * -------------------------------------------------------------------------- */

export function useInboxFeed(filter: "all" | "unread", enabled = true) {
  return useInfiniteQuery({
    queryKey: notificationKeys.inbox(filter),
    queryFn: ({ pageParam }) =>
      fetchInboxPage({
        limit: INBOX_PAGE_SIZE,
        unread: filter === "unread",
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
}

/* -------------------------------------------------------------------------- *
 * useMarkRead — Server Actions + key-prefix invalidation (06 §6.2)
 * -------------------------------------------------------------------------- */

export interface MarkReadApi {
  markRead: (ids: readonly string[]) => Promise<void>;
  markAllRead: () => Promise<void>;
  isMarking: boolean;
}

/**
 * Mark-read writers. Both invalidate the whole `notifications` key prefix so
 * bell and inbox refresh together; failures surface as one quiet error toast
 * (mark-read is never worth a modal).
 */
export function useMarkRead(): MarkReadApi {
  const queryClient = useQueryClient();
  const [isMarking, setIsMarking] = React.useState(false);

  const run = React.useCallback(
    async (
      action: () => Promise<
        { ok: true; data: { updated: number } } | { ok: false; error: ErrorEnvelope }
      >,
    ) => {
      setIsMarking(true);
      try {
        const result = await action();
        if (!result.ok) {
          toast.error("Could not update notifications", {
            description: result.error.error.code,
          });
          return;
        }
        if (result.data.updated > 0) {
          await queryClient.invalidateQueries({
            queryKey: notificationKeys.all,
          });
        }
      } finally {
        setIsMarking(false);
      }
    },
    [queryClient],
  );

  const markRead = React.useCallback(
    async (ids: readonly string[]) => {
      if (ids.length === 0) return;
      await run(() => markNotificationsReadAction({ ids: [...ids] }));
    },
    [run],
  );

  const markAllRead = React.useCallback(
    () => run(() => markAllNotificationsReadAction()),
    [run],
  );

  return { markRead, markAllRead, isMarking };
}

/* -------------------------------------------------------------------------- *
 * Small shared helpers
 * -------------------------------------------------------------------------- */

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Deep-link URL from a notification's `data` payload (09 §2.2 `data.url`). */
export function notificationDeepLink(data: unknown): string | null {
  if (typeof data !== "object" || data === null || !("url" in data)) {
    return null;
  }
  const { url } = data;
  // Internal app paths only — rendered snapshots never deep-link off-site.
  return typeof url === "string" && url.startsWith("/") ? url : null;
}
