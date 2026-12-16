"use client";

import {
  CalendarCheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "lucide-react";
import Link from "next/link";
import { useQueryState } from "nuqs";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  asCivilDate,
  formatCivil,
  isValidCivilDate,
  type CivilDate,
} from "@/lib/dates";

import { useAttendanceSettings, useToday } from "@/features/attendance/hooks";
import {
  useMarkedSheetsMonth,
  useOwnAttendanceMonth,
  useOwnTeacher,
  usePortalScope,
} from "@/features/portal/hooks";

/**
 * `/portal/attendance` (07 §7): the teacher's attendance surface —
 * (a) registers THEY marked this month (deep links reopen the §5 register
 * prefiltered) and (b) their OWN staff attendance record from the
 * institute-wide teacher sheet, read-only. All mirror reads; offline.
 */

function monthLabel(monthOf: CivilDate): string {
  return formatCivil(monthOf, "long").split(" ").slice(1).join(" ");
}

function shiftMonth(monthOf: CivilDate, delta: number): CivilDate {
  const year = Number(monthOf.slice(0, 4));
  const month = Number(monthOf.slice(5, 7)) - 1 + delta;
  const shifted = new Date(Date.UTC(year, month, 1));
  return asCivilDate(shifted.toISOString().slice(0, 10));
}

const STATUS_VARIANT: Record<
  string,
  "default" | "secondary" | "destructive" | "outline"
> = {
  present: "secondary",
  absent: "destructive",
  late: "outline",
  leave: "outline",
  half_day: "outline",
};

export function MyAttendance() {
  const scope = usePortalScope();
  const db = scope?.db;
  const settings = useAttendanceSettings(db);
  const today = useToday(settings.timeZone);
  const teacher = useOwnTeacher(scope);

  const [monthParam, setMonthParam] = useQueryState("month", {
    defaultValue: today,
  });
  const monthOf: CivilDate = isValidCivilDate(monthParam)
    ? monthParam
    : today;

  const marked = useMarkedSheetsMonth(db, scope?.userId, monthOf);
  const ownRecord = useOwnAttendanceMonth(db, teacher?.id, monthOf);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="icon"
          aria-label="Previous month"
          onClick={() => void setMonthParam(shiftMonth(monthOf, -1))}
        >
          <ChevronLeftIcon />
        </Button>
        <span className="min-w-32 text-center text-sm font-medium">
          {monthLabel(monthOf)}
        </span>
        <Button
          variant="outline"
          size="icon"
          aria-label="Next month"
          onClick={() => void setMonthParam(shiftMonth(monthOf, 1))}
        >
          <ChevronRightIcon />
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* ── Registers I marked ────────────────────────────────────────── */}
        <Card className="gap-3 py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">Registers I marked</CardTitle>
          </CardHeader>
          <CardContent className="px-4">
            {marked === undefined ? (
              <Skeleton className="h-24 w-full" />
            ) : marked.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No registers marked by you in {monthLabel(monthOf)}.
              </p>
            ) : (
              <ul className="flex flex-col divide-y">
                {marked.map((sheet) => (
                  <li
                    key={sheet.sheetId}
                    className="flex items-center justify-between gap-2 py-2"
                  >
                    <div className="flex flex-col">
                      <span className="text-sm font-medium">
                        {sheet.groupLabelText}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {isValidCivilDate(sheet.date)
                          ? formatCivil(sheet.date, "medium")
                          : sheet.date}
                        {sheet.rosterCount !== null
                          ? ` · ${sheet.rosterCount} on roster`
                          : ""}
                      </span>
                    </div>
                    <Button asChild variant="ghost" size="sm">
                      <Link
                        href={{
                          pathname: "/attendance",
                          query: { group: sheet.groupKey, date: sheet.date },
                        }}
                      >
                        <CalendarCheckIcon /> Open
                      </Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* ── My own record ─────────────────────────────────────────────── */}
        <Card className="gap-3 py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">My attendance record</CardTitle>
          </CardHeader>
          <CardContent className="px-4">
            {ownRecord === undefined ? (
              <Skeleton className="h-24 w-full" />
            ) : ownRecord.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No staff attendance marked in {monthLabel(monthOf)}.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Remarks</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {ownRecord.map((day) => (
                    <TableRow key={day.date}>
                      <TableCell className="tabular-nums">
                        {isValidCivilDate(day.date)
                          ? formatCivil(day.date, "medium")
                          : day.date}
                      </TableCell>
                      <TableCell>
                        <Badge variant={STATUS_VARIANT[day.status] ?? "outline"}>
                          {day.status.replace("_", " ")}
                        </Badge>
                        {day.approvalStatus === "pending" ? (
                          <Badge className="ms-1" variant="outline">
                            leave pending
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {day.remarks ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
