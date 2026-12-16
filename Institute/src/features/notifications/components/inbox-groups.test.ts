import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupByDay } from "@/features/notifications/components/inbox-groups";
import type { InboxNotificationDto } from "@/features/notifications/schemas";

function row(id: string, createdAt: string): InboxNotificationDto {
  return {
    id,
    templateKey: "fees.dues_generated_digest",
    title: "t",
    body: "b",
    data: null,
    readAt: null,
    createdAt,
  };
}

describe("groupByDay", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-27T12:00:00"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("groups a newest-first feed into contiguous day sections with calm labels", () => {
    const groups = groupByDay([
      row("a", "2026-07-27T09:00:00"),
      row("b", "2026-07-26T18:30:00"),
      row("c", "2026-07-26T08:00:00"),
      row("d", "2026-01-05T10:00:00"),
    ]);

    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([
      ["a"],
      ["b", "c"],
      ["d"],
    ]);
    expect(groups[0]?.label).toBe("Today");
    expect(groups[1]?.label).toBe("Yesterday");
    expect(groups[2]?.label).toBe("Monday, 5 January 2026");
  });

  it("returns nothing for an empty feed", () => {
    expect(groupByDay([])).toEqual([]);
  });
});
