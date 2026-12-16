"use client";

import * as React from "react";
import { formatDistanceToNowStrict } from "date-fns";
import {
  CalendarCheck2Icon,
  CircleAlertIcon,
  ClipboardListIcon,
  MegaphoneIcon,
  ReceiptTextIcon,
  UsersIcon,
  WalletIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { truncate } from "@/features/notifications/hooks";
import type { InboxNotificationDto } from "@/features/notifications/schemas";

/**
 * One rendered notification row — shared by the bell popover (compact) and
 * the inbox list. Rows are immutable rendered snapshots (09 §2.2): title,
 * body, relative time, an unread dot, and an event-family icon derived from
 * the `template_key` prefix (`fees.*`, `attendance.*`, `announcements.*`, …
 * — anything else is "system").
 */

const FAMILY_ICONS: Record<string, LucideIcon> = {
  fees: ReceiptTextIcon,
  attendance: CalendarCheck2Icon,
  announcements: MegaphoneIcon,
  marks: ClipboardListIcon,
  students: UsersIcon,
  teachers: UsersIcon,
  expenses: WalletIcon,
};

export function familyIcon(templateKey: string): LucideIcon {
  const family = templateKey.split(".")[0] ?? "";
  return FAMILY_ICONS[family] ?? CircleAlertIcon;
}

function relativeTime(iso: string): string {
  return formatDistanceToNowStrict(new Date(iso), { addSuffix: true });
}

export function NotificationItem({
  notification,
  onSelect,
  compact = false,
}: {
  notification: InboxNotificationDto;
  /** Click handler — the caller marks read and follows the deep link. */
  onSelect?: (notification: InboxNotificationDto) => void;
  /** Bell-popover density (tighter padding, shorter preview). */
  compact?: boolean;
}) {
  const unread = notification.readAt === null;
  const title = notification.title ?? "Notification";
  // `familyIcon` returns a STATIC module-level component (the lucide icon
  // from the map above), never a new one — createElement keeps that explicit
  // for react-hooks/static-components.
  const icon = React.createElement(familyIcon(notification.templateKey), {
    "aria-hidden": true,
    className: "size-3.5",
  });

  return (
    <button
      type="button"
      onClick={() => onSelect?.(notification)}
      className={cn(
        "flex w-full items-start gap-3 rounded-md text-start transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        compact ? "px-2 py-2" : "px-3 py-2.5",
      )}
    >
      <span
        className={cn(
          "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full",
          unread ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
        )}
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2">
          <span
            className={cn(
              "truncate text-sm",
              unread ? "font-medium" : "text-foreground/90",
            )}
          >
            {title}
          </span>
          <time
            dateTime={notification.createdAt}
            className="shrink-0 text-xs text-muted-foreground"
          >
            {relativeTime(notification.createdAt)}
          </time>
        </span>
        <span
          className={cn(
            "text-xs text-muted-foreground",
            compact ? "line-clamp-1" : "line-clamp-2",
          )}
        >
          {compact ? truncate(notification.body, 90) : notification.body}
        </span>
      </span>
      {unread ? (
        <span
          aria-hidden="true"
          className="mt-2 size-1.5 shrink-0 rounded-full bg-primary"
        />
      ) : null}
      <span className="sr-only">{unread ? "Unread" : "Read"}</span>
    </button>
  );
}
