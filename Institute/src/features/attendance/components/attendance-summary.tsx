"use client";

import { ChevronLeftIcon, ChevronRightIcon, CalendarCheckIcon } from "lucide-react";
import Link from "next/link";
import { useQueryState } from "nuqs";
import * as React from "react";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ComboBox } from "@/components/forms";
import { asCivilDate, formatCivil, isValidCivilDate, monthRange, type CivilDate } from "@/lib/dates";
import { cn } from "@/lib/utils";

import {
  parseGroupKey,
  useAttendanceScope,
  useAttendanceSettings,
  useMarkableGroups,
  useMonthSummary,
  useStudentOptions,
  useToday,
  type DaySummary,
} from "@/features/attendance/hooks";
import { StudentAttendanceStatement } from "@/features/attendance/components/student-attendance-statement";

/**
 * Monthly summary (07 §5.2): a month calendar per class group — each marked
 * day shows its exception counts and deep-links into that day's register
 * (`/attendance?date=&group=`). Days without a sheet render muted: no sheet
 * ⇒ no data (07 §5.7). Below it, a per-student month statement (same
 * component the students profile embeds).
 */

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

function monthLabel(monthOf: CivilDate): string {
  return formatCivil(monthOf, "long").split(" ").slice(1).join(" ");
}

function shiftMonth(monthOf: CivilDate, delta: number): CivilDate {
  const year = Number(monthOf.slice(0, 4));
  const month = Number(monthOf.slice(5, 7)) - 1 + delta;
  const shifted = new Date(Date.UTC(year, month, 1));
  return asCivilDate(
    `${String(shifted.getUTCFullYear()).padStart(4, "0")}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-01`,
  );
}

export function AttendanceSummary() {
  const scope = useAttendanceScope();
  const db = scope?.db;
  const settings = useAttendanceSettings(db);
  const today = useToday(settings.timeZone);

  const [groupParam, setGroupParam] = useQueryState("group");
  const [monthParam, setMonthParam] = useQueryState("month", {
    defaultValue: `${today.slice(0, 7)}-01`,
  });
  const monthOf: CivilDate = isValidCivilDate(monthParam)
    ? monthParam
    : asCivilDate(`${today.slice(0, 7)}-01`);

  const groups = useMarkableGroups(scope);
  const selectedKey =
    groupParam !== null && groups?.some((g) => g.key === groupParam) === true
      ? groupParam
      : (groups?.[0]?.key ?? undefined);
  const triple = parseGroupKey(selectedKey);

  const summaries = useMonthSummary(db, triple, monthOf);
  const students = useStudentOptions(db);
  const [studentId, setStudentId] = React.useState<string | undefined>(undefined);

  if (scope === undefined || groups === undefined) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-9 w-full max-w-md" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (groups.length === 0) {
    return (
      <EmptyState
        icon={CalendarCheckIcon}
        title="Nothing to summarize yet"
        description="Once attendance is marked, monthly summaries appear here."
      />
    );
  }

  const byDate = new Map<string, DaySummary>(
    (summaries ?? []).map((day) => [day.date, day]),
  );
  const { start, end } = monthRange(monthOf);
  const daysInMonth = Number(end.slice(8, 10));
  // Monday-first column of the 1st (Date.getUTCDay: 0=Sun).
  const firstWeekday =
    (new Date(`${start}T00:00:00.000Z`).getUTCDay() + 6) % 7;
  const markedDays = summaries?.length ?? 0;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <ComboBox
          options={groups.map((group) => ({ value: group.key, label: group.label }))}
          value={selectedKey}
          onValueChange={(value) => {
            if (value !== undefined) void setGroupParam(value);
          }}
          placeholder="Pick a class"
          searchPlaceholder="Search classes…"
          className="w-64"
        />
        <div className="ms-auto flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="Previous month"
            onClick={() => void setMonthParam(shiftMonth(monthOf, -1))}
          >
            <ChevronLeftIcon />
          </Button>
          <span className="min-w-32 text-center text-sm font-medium">
            {monthLabel(monthOf)}
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="Next month"
            onClick={() => void setMonthParam(shiftMonth(monthOf, 1))}
          >
            <ChevronRightIcon />
          </Button>
        </div>
      </div>

      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Badge variant="secondary">{markedDays} marked day(s)</Badge>
        <span>Tap a day to open its register.</span>
      </div>

      {/* ---- calendar grid -------------------------------------------------- */}
      <div className="grid grid-cols-7 gap-1.5">
        {WEEKDAYS.map((weekday) => (
          <div
            key={weekday}
            className="pb-1 text-center text-xs font-medium text-muted-foreground"
          >
            {weekday}
          </div>
        ))}
        {Array.from({ length: firstWeekday }, (_, i) => (
          <div key={`pad-${i}`} />
        ))}
        {Array.from({ length: daysInMonth }, (_, i) => {
          const date = asCivilDate(
            `${monthOf.slice(0, 7)}-${String(i + 1).padStart(2, "0")}`,
          );
          const day = byDate.get(date);
          const isFuture = date > today;
          const cell = (
            <div
              className={cn(
                "flex min-h-16 flex-col items-start gap-1 rounded-lg border p-2 text-sm",
                day === undefined && "bg-muted/40 text-muted-foreground",
                day !== undefined && "hover:bg-accent",
                date === today && "border-ring",
                isFuture && "opacity-50",
              )}
            >
              <span className="text-xs tabular-nums">{i + 1}</span>
              {day !== undefined ? (
                day.absent + day.late + day.leave + day.halfDay === 0 ? (
                  <span className="text-xs text-status-present">All present</span>
                ) : (
                  <span className="flex flex-wrap gap-1">
                    {day.absent > 0 ? (
                      <Badge className="bg-status-absent/15 text-status-absent" variant="secondary">
                        {day.absent} A
                      </Badge>
                    ) : null}
                    {day.late > 0 ? (
                      <Badge className="bg-status-late/15 text-status-late" variant="secondary">
                        {day.late} L
                      </Badge>
                    ) : null}
                    {day.leave + day.halfDay > 0 ? (
                      <Badge className="bg-status-leave/15 text-status-leave" variant="secondary">
                        {day.leave + day.halfDay}
                      </Badge>
                    ) : null}
                  </span>
                )
              ) : null}
            </div>
          );
          return day !== undefined ? (
            <Link
              key={date}
              href={{ pathname: "/attendance", query: { date, group: selectedKey } }}
              aria-label={`Open register for ${formatCivil(date, "long")}`}
            >
              {cell}
            </Link>
          ) : (
            <div key={date}>{cell}</div>
          );
        })}
      </div>

      {/* ---- per-student statement ------------------------------------------ */}
      <div className="flex flex-col gap-3 border-t pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold">Student statement</h2>
          <ComboBox
            options={students ?? []}
            value={studentId}
            onValueChange={setStudentId}
            placeholder="Pick a student"
            searchPlaceholder="Search students…"
            className="w-64"
            clearable
          />
        </div>
        {studentId !== undefined ? (
          <StudentAttendanceStatement studentId={studentId} monthOf={monthOf} />
        ) : (
          <p className="text-sm text-muted-foreground">
            Pick a student to see their month at a glance.
          </p>
        )}
      </div>
    </div>
  );
}
