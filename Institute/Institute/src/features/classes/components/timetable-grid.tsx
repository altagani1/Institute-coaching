"use client";

import { PlusIcon } from "lucide-react";
import * as React from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import { clockToMinutes, wireTimeToClock, type ScheduleRow } from "../types";

/**
 * Week grid (07 §1.2): rows are periods (distinct start–end times), columns
 * are ISO days Monday-first. Presentational — the screen supplies filtered
 * slots, cell rendering and (for admins, online, section view) the
 * click-empty-cell assign handler.
 */

export interface Period {
  start: string; // HH:MM
  end: string;
}

export const DEFAULT_PERIODS: Period[] = Array.from({ length: 8 }, (_, i) => {
  const startMin = 8 * 60 + i * 45;
  const fmt = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return { start: fmt(startMin), end: fmt(startMin + 45) };
});

const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** Distinct sorted periods across slots, merged with the default grid. */
export function derivePeriods(slots: readonly ScheduleRow[]): Period[] {
  const byKey = new Map<string, Period>();
  for (const period of DEFAULT_PERIODS) {
    byKey.set(`${period.start}-${period.end}`, period);
  }
  for (const slot of slots) {
    const period = {
      start: wireTimeToClock(slot.start_time),
      end: wireTimeToClock(slot.end_time),
    };
    byKey.set(`${period.start}-${period.end}`, period);
  }
  return [...byKey.values()].sort(
    (a, b) => clockToMinutes(a.start) - clockToMinutes(b.start),
  );
}

export function TimetableGrid({
  slots,
  renderSlot,
  onEmptyCellClick,
  loading = false,
}: {
  /** Already filtered to one section (or one teacher). */
  slots: readonly ScheduleRow[];
  renderSlot: (slot: ScheduleRow) => React.ReactNode;
  /** Present = editable (admin, online, section view). */
  onEmptyCellClick?: (day: number, period: Period) => void;
  loading?: boolean;
}) {
  const periods = React.useMemo(() => derivePeriods(slots), [slots]);
  const days = React.useMemo(() => {
    const hasSunday = slots.some((slot) => slot.day_of_week === 7);
    return hasSunday ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5, 6];
  }, [slots]);

  const slotFor = (day: number, period: Period): ScheduleRow | undefined =>
    slots.find(
      (slot) =>
        slot.day_of_week === day &&
        wireTimeToClock(slot.start_time) === period.start &&
        wireTimeToClock(slot.end_time) === period.end,
    );

  if (loading) {
    return (
      <div className="flex flex-col gap-2">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    );
  }

  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-[720px] border-collapse text-sm">
        <caption className="sr-only">Weekly timetable</caption>
        <thead>
          <tr className="bg-muted/50">
            <th scope="col" className="w-28 border-e p-2 text-start font-medium">
              Period
            </th>
            {days.map((day) => (
              <th
                key={day}
                scope="col"
                className="border-e p-2 text-start font-medium last:border-e-0"
              >
                {DAY_LABELS[day - 1]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {periods.map((period) => (
            <tr key={`${period.start}-${period.end}`} className="border-t">
              <th
                scope="row"
                className="border-e p-2 text-start align-top text-xs font-medium text-muted-foreground tabular-nums"
              >
                {period.start}
                <br />
                {period.end}
              </th>
              {days.map((day) => {
                const slot = slotFor(day, period);
                return (
                  <td
                    key={day}
                    className="h-14 min-w-24 border-e p-1 align-top last:border-e-0"
                  >
                    {slot !== undefined ? (
                      renderSlot(slot)
                    ) : onEmptyCellClick !== undefined ? (
                      <button
                        type="button"
                        onClick={() => onEmptyCellClick(day, period)}
                        aria-label={`Assign ${DAY_LABELS[day - 1]} ${period.start}`}
                        className={cn(
                          "group flex size-full min-h-12 items-center justify-center rounded-sm",
                          "text-transparent transition-colors hover:bg-accent hover:text-muted-foreground",
                          "focus-visible:ring-ring focus-visible:text-muted-foreground focus-visible:ring-2 focus-visible:outline-none",
                        )}
                      >
                        <PlusIcon className="size-4" aria-hidden="true" />
                      </button>
                    ) : null}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
