import { format, isToday, isYesterday } from "date-fns";

import type { InboxNotificationDto } from "@/features/notifications/schemas";

/**
 * Chronological day-grouping for the inbox feed (already newest-first from
 * the keyset query). Pure — unit-tested without DOM. Labels are civil days
 * in the DEVICE's timezone: the inbox is a personal reading surface, not a
 * business-date ledger (ADR-8 civil dates govern domain data, not this).
 */
export interface InboxDayGroup {
  /** Stable per-day key (`yyyy-MM-dd`). */
  key: string;
  /** "Today" / "Yesterday" / "Monday, 20 July 2026". */
  label: string;
  items: InboxNotificationDto[];
}

export function dayLabel(date: Date): string {
  if (isToday(date)) return "Today";
  if (isYesterday(date)) return "Yesterday";
  return format(date, "EEEE, d MMMM yyyy");
}

export function groupByDay(
  items: readonly InboxNotificationDto[],
): InboxDayGroup[] {
  const groups: InboxDayGroup[] = [];
  let current: InboxDayGroup | undefined;
  for (const item of items) {
    const date = new Date(item.createdAt);
    const key = format(date, "yyyy-MM-dd");
    if (current === undefined || current.key !== key) {
      current = { key, label: dayLabel(date), items: [] };
      groups.push(current);
    }
    current.items.push(item);
  }
  return groups;
}
