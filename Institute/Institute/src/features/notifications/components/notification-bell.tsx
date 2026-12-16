"use client";

import * as React from "react";
import Link from "next/link";
import type { Route } from "next";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { BellIcon, CheckCheckIcon, WifiOffIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { useOnlineStatus } from "@/hooks/use-online-status";
import {
  useBellPoll,
  useMarkRead,
  useUnreadTitleSuffix,
  notificationDeepLink,
} from "@/features/notifications/hooks";
import { NotificationItem } from "@/features/notifications/components/notification-item";
import type { InboxNotificationDto } from "@/features/notifications/schemas";

/**
 * Topbar notifications bell (06 §8.4/§10.1; 09 §4.1): unread badge + popover
 * with the 8 latest rendered snapshots. Transport is the ratified 60 s poll
 * (visible tab) + focus refetch + sync-cycle invalidation — no sockets, no
 * sounds, no pulse animations. Selecting an item marks THAT item read and
 * follows its deep link; "mark all read" clears the badge in one action.
 */
export function NotificationBell() {
  const router = useRouter();
  const online = useOnlineStatus();
  const { data: session, status } = useSession();
  const [open, setOpen] = React.useState(false);

  // The bell exists only inside a tenant session (impersonation included —
  // it carries an instituteId). The platform console has no tenant inbox.
  const eligible =
    status === "authenticated" &&
    session?.user.instituteId != null &&
    session.user.instituteId !== "";

  const bell = useBellPoll({
    enabled: eligible && online,
    notifyOnNew: true,
  });
  const { markRead, markAllRead, isMarking } = useMarkRead();

  const unreadCount = bell.data?.unreadCount;
  useUnreadTitleSuffix(eligible ? unreadCount : undefined);

  if (!eligible) return null;

  const select = (notification: InboxNotificationDto): void => {
    if (notification.readAt === null) void markRead([notification.id]);
    const url = notificationDeepLink(notification.data);
    setOpen(false);
    if (url !== null) router.push(url as Route);
  };

  const badge = unreadCount ?? 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" className="relative">
          <BellIcon />
          {badge > 0 ? (
            <span
              aria-hidden="true"
              className="absolute end-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-medium text-primary-foreground"
            >
              {badge > 99 ? "99+" : badge}
            </span>
          ) : null}
          <span className="sr-only">
            Notifications{badge > 0 ? ` (${badge} unread)` : ""}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[calc(100vw-1rem)] p-0">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <p className="text-sm font-medium">Notifications</p>
          {badge > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
              disabled={isMarking || !online}
              onClick={() => void markAllRead()}
            >
              <CheckCheckIcon className="size-3.5" />
              Mark all read
            </Button>
          ) : null}
        </div>
        <Separator />

        {!online && bell.data === undefined ? (
          <BellNote icon={<WifiOffIcon className="size-4" />}>
            Notifications require a connection.
          </BellNote>
        ) : bell.isPending ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : bell.isError ? (
          <BellNote>Could not load notifications — try again shortly.</BellNote>
        ) : bell.data !== undefined && bell.data.items.length === 0 ? (
          <BellNote>You&apos;re all caught up.</BellNote>
        ) : (
          <div className="flex max-h-96 flex-col gap-0.5 overflow-y-auto p-1.5">
            {!online ? (
              <p className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                Offline — showing the last loaded notifications.
              </p>
            ) : null}
            {bell.data?.items.map((notification) => (
              <NotificationItem
                key={notification.id}
                notification={notification}
                onSelect={select}
                compact
              />
            ))}
          </div>
        )}

        <Separator />
        <div className="p-1.5">
          <Button
            asChild
            variant="ghost"
            size="sm"
            className="w-full justify-center text-xs"
          >
            <Link href="/notifications" onClick={() => setOpen(false)}>
              View all notifications
            </Link>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function BellNote({
  icon,
  children,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-center gap-2 px-4 py-8 text-sm text-muted-foreground">
      {icon}
      <span>{children}</span>
    </div>
  );
}
