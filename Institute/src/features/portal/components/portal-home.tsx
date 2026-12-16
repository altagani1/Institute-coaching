"use client";

import {
  ArrowRightIcon,
  CalendarCheckIcon,
  CheckIcon,
  ClipboardListIcon,
  ClockIcon,
  MegaphoneIcon,
  SchoolIcon,
  UserRoundIcon,
  WalletIcon,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCivil, isValidCivilDate } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { cn } from "@/lib/utils";

import {
  useAttendanceSettings,
  useToday,
} from "@/features/attendance/hooks";
import { usePublishedAnnouncements } from "@/features/announcements/hooks";
import { formatInstant } from "@/features/announcements/components/format";
import {
  groupLabel,
  useClassCards,
  useOwnPayslips,
  useOwnTeacher,
  usePendingTests,
  usePortalScope,
  useStructureLabels,
  useTeacherGroups,
  useTodayPeriods,
} from "@/features/portal/hooks";
import {
  formatPeriodLabel,
  textOf,
} from "@/features/portal/portal-core";

/**
 * `/portal` — the teacher home (07 §7.2 "portal dashboard"): today's
 * periods from the `class_schedules` mirror, per-class cards with the
 * attendance-taken-today nudge, pending marks entry, recent announcements
 * and the latest payslip. Pure composition — every number comes from other
 * modules' mirrors, pre-scoped to the signed-in teacher, fully offline.
 */

/** Minutes since midnight in the institute's timezone (stable per mount). */
function nowMinutesInZone(timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (type: "hour" | "minute"): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return get("hour") * 60 + get("minute");
}

function SectionCard({
  title,
  icon: Icon,
  action,
  children,
}: {
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="flex-row items-center justify-between px-4">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
          {title}
        </CardTitle>
        {action}
      </CardHeader>
      <CardContent className="px-4">{children}</CardContent>
    </Card>
  );
}

export function PortalHome() {
  const scope = usePortalScope();
  const db = scope?.db;
  const settings = useAttendanceSettings(db);
  const today = useToday(settings.timeZone);
  const nowMinutes = React.useMemo(
    () => nowMinutesInZone(settings.timeZone),
    [settings.timeZone],
  );

  const teacher = useOwnTeacher(scope);
  const teacherId = teacher?.id;
  const labels = useStructureLabels(db);
  const groups = useTeacherGroups(db, teacherId);
  const periods = useTodayPeriods(db, teacherId, today, nowMinutes);
  const cards = useClassCards(db, groups, today);
  const pending = usePendingTests(db, groups, today);
  const payslips = useOwnPayslips(db, teacherId);
  const announcements = usePublishedAnnouncements(db ?? null);

  if (scope === undefined || teacher === undefined) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (teacher === null) {
    return (
      <EmptyState
        icon={UserRoundIcon}
        title="No teacher profile linked"
        description="Your account has no teacher record yet — ask your administrator to link one."
      />
    );
  }

  const latestSlip = payslips?.[0];

  return (
    <div className="flex flex-col gap-4">
      {/* ── Today strip ─────────────────────────────────────────────────── */}
      <SectionCard title={`Today · ${formatCivil(today, "long")}`} icon={ClockIcon}>
        {periods === undefined || labels === undefined ? (
          <Skeleton className="h-10 w-full" />
        ) : periods.periods.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No periods scheduled today.
          </p>
        ) : (
          <ol className="flex flex-wrap gap-2">
            {periods.periods.map((period) => {
              const current = periods.currentId === period.id;
              return (
                <li
                  key={period.id}
                  className={cn(
                    "flex min-w-40 flex-col gap-0.5 rounded-md border p-2",
                    current && "border-primary bg-primary/5",
                  )}
                >
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {period.startClock}–{period.endClock}
                    {period.room !== null ? ` · ${period.room}` : ""}
                    {current ? (
                      <Badge className="ms-2" variant="default">
                        Now
                      </Badge>
                    ) : null}
                  </span>
                  <span className="text-sm font-medium">
                    {labels.subjects.get(period.subjectId) ?? "?"}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {groupLabel(labels, period)}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </SectionCard>

      {/* ── My classes ──────────────────────────────────────────────────── */}
      <SectionCard title="My classes" icon={SchoolIcon}>
        {cards === undefined || labels === undefined ? (
          <Skeleton className="h-24 w-full" />
        ) : cards.length === 0 ? (
          <EmptyState
            icon={SchoolIcon}
            title="No assigned classes"
            description="When the admin assigns you subjects and sections, they appear here."
            className="py-8"
          />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {cards.map((card) => (
              <div
                key={card.group.key}
                className="flex flex-col gap-2 rounded-md border p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-medium">
                    {groupLabel(labels, card.group)}
                  </span>
                  {card.attendanceTakenToday ? (
                    <Badge variant="secondary">
                      <CheckIcon aria-hidden="true" /> Attendance taken
                    </Badge>
                  ) : (
                    <Badge variant="outline">Attendance due</Badge>
                  )}
                </div>
                <span className="text-xs text-muted-foreground">
                  {card.studentCount} student{card.studentCount === 1 ? "" : "s"}
                  {" · "}
                  {card.group.subjectIds
                    .map((id) => labels.subjects.get(id) ?? "?")
                    .join(", ")}
                </span>
                <Button asChild variant="outline" size="sm" className="self-start">
                  <Link
                    href={{
                      pathname: "/attendance",
                      query: { group: card.group.key, date: today },
                    }}
                  >
                    <CalendarCheckIcon /> Mark attendance
                  </Link>
                </Button>
              </div>
            ))}
          </div>
        )}
      </SectionCard>

      {/* ── Pending work ────────────────────────────────────────────────── */}
      <SectionCard title="Pending marks entry" icon={ClipboardListIcon}>
        {pending === undefined ? (
          <Skeleton className="h-16 w-full" />
        ) : pending.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            All caught up — no tests waiting for marks.
          </p>
        ) : (
          <ul className="flex flex-col divide-y">
            {pending.map((test) => (
              <li
                key={test.testId}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">
                    {test.subjectName} · {test.groupLabelText}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {test.sessionName}
                    {isValidCivilDate(test.testDate)
                      ? ` · ${formatCivil(test.testDate, "medium")}`
                      : ""}
                    {" · "}
                    {test.entered}/{test.expected} entered
                  </span>
                </div>
                <Button asChild variant="ghost" size="sm">
                  <Link
                    href={{
                      pathname: "/marks",
                      query: { session: test.sessionId, test: test.testId },
                    }}
                  >
                    Enter marks <ArrowRightIcon />
                  </Link>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* ── Recent announcements ──────────────────────────────────────── */}
        <SectionCard
          title="Announcements"
          icon={MegaphoneIcon}
          action={
            <Button asChild variant="ghost" size="sm">
              <Link href="/announcements">
                All <ArrowRightIcon />
              </Link>
            </Button>
          }
        >
          {announcements === undefined ? (
            <Skeleton className="h-16 w-full" />
          ) : announcements.length === 0 ? (
            <p className="text-sm text-muted-foreground">No announcements.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {announcements.slice(0, 3).map((row) => (
                <li key={row.id} className="flex flex-col">
                  <span className="text-sm font-medium">{row.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {formatInstant(row.publish_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        {/* ── Salary summary ────────────────────────────────────────────── */}
        <SectionCard
          title="Salary"
          icon={WalletIcon}
          action={
            <Button asChild variant="ghost" size="sm">
              <Link href="/portal/salary">
                Payslips <ArrowRightIcon />
              </Link>
            </Button>
          }
        >
          {payslips === undefined ? (
            <Skeleton className="h-12 w-full" />
          ) : latestSlip === undefined ? (
            <p className="text-sm text-muted-foreground">
              No payslips yet — they appear here once payroll runs.
            </p>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-col">
                <span className="text-sm font-medium">
                  {formatPeriodLabel(latestSlip.period)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {latestSlip.downloadable
                    ? formatPKR(latestSlip.netPaisa)
                    : "Amount available once paid"}
                </span>
              </div>
              <Badge
                variant={latestSlip.status === "paid" ? "default" : "outline"}
              >
                {latestSlip.status}
              </Badge>
            </div>
          )}
        </SectionCard>
      </div>

      <div className="text-xs text-muted-foreground">
        Signed in as {textOf(teacher["full_name"], "teacher")} ·{" "}
        <Link className="underline underline-offset-2" href="/portal/profile">
          My profile
        </Link>
      </div>
    </div>
  );
}
