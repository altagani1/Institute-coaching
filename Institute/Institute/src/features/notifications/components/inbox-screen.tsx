"use client";

import * as React from "react";
import type { Route } from "next";
import { useRouter } from "next/navigation";
import { useQueryState } from "nuqs";
import { CheckCheckIcon, WifiOffIcon } from "lucide-react";

import { EmptyState } from "@/components/states/empty-state";
import { ErrorState } from "@/components/states/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useOnlineStatus } from "@/hooks/use-online-status";
import {
  notificationDeepLink,
  useBellPoll,
  useInboxFeed,
  useMarkRead,
} from "@/features/notifications/hooks";
import { groupByDay } from "@/features/notifications/components/inbox-groups";
import { NotificationItem } from "@/features/notifications/components/notification-item";
import type { InboxNotificationDto } from "@/features/notifications/schemas";

/**
 * The /notifications inbox (09 §4.1/§7 "Inbox" tab; 06 §7 feed semantics):
 * a chronological, day-grouped list of the caller's OWN in-app rows —
 * deliberately not a DataTable. Cursor-keyset infinite scroll via
 * `GET /api/v1/notifications`; unread/all filter held in the URL (nuqs);
 * selecting a row marks it read and follows its deep link. Online-only
 * (category O): offline shows a calm "requires connection" state — the
 * inbox is delivery history, not the content store (announcements remain
 * readable offline on their own page).
 */
export function InboxScreen() {
  const router = useRouter();
  const online = useOnlineStatus();
  const [filterParam, setFilterParam] = useQueryState("filter");
  const filter = filterParam === "unread" ? "unread" : "all";

  const feed = useInboxFeed(filter, online);
  // The badge count for the header button; shares the bell's cache entry.
  const bell = useBellPoll({ enabled: online });
  const { markRead, markAllRead, isMarking } = useMarkRead();

  const items = React.useMemo(
    () => (feed.data?.pages ?? []).flatMap((page) => page.items),
    [feed.data],
  );
  const groups = React.useMemo(() => groupByDay(items), [items]);
  const unreadCount = bell.data?.unreadCount ?? 0;

  // Infinite scroll: a sentinel below the list fetches the next page as it
  // scrolls into view; the "Load more" button doubles as the a11y fallback.
  const sentinelRef = React.useRef<HTMLDivElement | null>(null);
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = feed;
  React.useEffect(() => {
    const sentinel = sentinelRef.current;
    if (sentinel === null || hasNextPage !== true) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void fetchNextPage();
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, items.length]);

  const select = (notification: InboxNotificationDto): void => {
    if (notification.readAt === null) void markRead([notification.id]);
    const url = notificationDeepLink(notification.data);
    if (url !== null) router.push(url as Route);
  };

  if (!online && feed.data === undefined) {
    return (
      <EmptyState
        icon={WifiOffIcon}
        title="Notifications require a connection"
        description="Your inbox is delivery history and loads online. Announcements remain readable offline on their own page."
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={filter}
          onValueChange={(value) =>
            void setFilterParam(value === "unread" ? "unread" : null)
          }
        >
          <TabsList>
            <TabsTrigger value="all">All</TabsTrigger>
            <TabsTrigger value="unread">
              Unread{unreadCount > 0 ? ` (${unreadCount})` : ""}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={!online || isMarking || unreadCount === 0}
          onClick={() => void markAllRead()}
        >
          <CheckCheckIcon className="size-3.5" />
          Mark all read
        </Button>
      </div>

      {feed.isPending ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : feed.isError ? (
        <ErrorState
          title="Could not load notifications"
          description="Check your connection and try again."
          onRetry={() => void feed.refetch()}
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={CheckCheckIcon}
          title="You're all caught up"
          description={
            filter === "unread"
              ? "No unread notifications."
              : "Notifications about fees, attendance, announcements and system events appear here."
          }
        />
      ) : (
        <div className="flex flex-col gap-5">
          {groups.map((group) => (
            <section key={group.key} aria-label={group.label}>
              <h2 className="px-3 pb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {group.label}
              </h2>
              <div className="flex flex-col gap-0.5 rounded-lg border p-1.5">
                {group.items.map((notification) => (
                  <NotificationItem
                    key={notification.id}
                    notification={notification}
                    onSelect={select}
                  />
                ))}
              </div>
            </section>
          ))}

          <div ref={sentinelRef} aria-hidden="true" />
          {hasNextPage === true ? (
            <Button
              variant="ghost"
              size="sm"
              className="self-center text-muted-foreground"
              disabled={isFetchingNextPage || !online}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage ? "Loading…" : "Load more"}
            </Button>
          ) : (
            <p className="self-center pb-2 text-xs text-muted-foreground">
              End of your notifications.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
