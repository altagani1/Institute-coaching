"use client";

import { formatDistanceToNowStrict } from "date-fns";
import {
  CakeIcon,
  ClipboardCheckIcon,
  MegaphoneIcon,
  PauseCircleIcon,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { asCivilDate, formatCivil, type CivilDate } from "@/lib/dates";
import {
  useMirrorValue,
  useStableNow,
  useWidgetMode,
} from "@/features/dashboard/hooks";
import {
  computeAnnouncements,
  computeAttendanceToday,
  computeBirthdays,
  computeHeldCount,
} from "@/features/dashboard/mirror-compute";
import type {
  AnnouncementItem,
  AttendanceTodaySummary,
  BirthdayItem,
  HeldPaymentsStat,
  TeacherGroupRef,
} from "@/features/dashboard/types";
import {
  AsOfBadge,
  StatValue,
  WidgetFrame,
  WidgetSkeleton,
} from "@/features/dashboard/components/widget-frame";

/**
 * Operational widget boundaries (07 §6.3 #8–#11). Attendance is FULLY
 * computable from the mirror — the mirror is the source of truth for this
 * device's own marks, so it renders WITHOUT the staleness badge (07 §6.3
 * table, #8) and prefers the mirror whenever a sync scope is mounted.
 */

/* ---------------------------------- #8 ----------------------------------- */

export function AttendanceTodayWidget({
  server,
  date,
  groups,
}: {
  /** Absent in the offline shell (05 §1.4) — the mirror recompute stands alone. */
  server?: AttendanceTodaySummary;
  date: CivilDate;
  /** Teacher variant: own sections only (null = institute-wide). */
  groups: TeacherGroupRef[] | null;
}) {
  const { mirror } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) =>
      computeAttendanceToday(
        await db.attendance_sheets.toArray(),
        await db.attendance_entries.toArray(),
        await db.enrollments.toArray(),
        date,
        groups ?? undefined,
      ),
    [
      date,
      groups === null
        ? ""
        : groups.map((g) => `${g.classId}|${g.sectionId}|${g.batchId}`).join(","),
    ],
  );
  const stat = mirror ? (local ?? server) : (server ?? local);
  if (stat === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title={groups === null ? "Today's attendance" : "My sections today"}
      icon={ClipboardCheckIcon}
      footerHref="/attendance"
      footerLabel="Open register"
    >
      {stat.sheetsMarked === 0 ? (
        <p className="py-6 text-sm text-muted-foreground">
          No registers marked yet today.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <StatValue
            value={stat.percentage === null ? "—" : `${stat.percentage.toFixed(1)}%`}
            caption={`${stat.sheetsMarked} register${stat.sheetsMarked === 1 ? "" : "s"} · ${stat.roster} students`}
          />
          <div className="flex flex-wrap gap-1.5 text-xs">
            <Badge variant="secondary">{stat.present} present</Badge>
            <Badge
              variant="secondary"
              className="text-destructive dark:text-red-400"
            >
              {stat.absent} absent
            </Badge>
            <Badge variant="secondary">{stat.late} late</Badge>
            {stat.leave > 0 ? (
              <Badge variant="secondary">{stat.leave} on leave</Badge>
            ) : null}
            {stat.halfDay > 0 ? (
              <Badge variant="secondary">{stat.halfDay} half-day</Badge>
            ) : null}
          </div>
        </div>
      )}
    </WidgetFrame>
  );
}

/* ---------------------------------- #9 ----------------------------------- */

export function HeldPaymentsWidget({ server }: { server?: HeldPaymentsStat }) {
  const { mirror, asOfLabel } = useWidgetMode();
  // The live mirror count also reflects holds pulled since the last server
  // render, so prefer it whenever a sync scope is mounted — badge only when
  // actually offline (the mirror may then lag the server's newest holds).
  const local = useMirrorValue(
    true,
    async (db) => computeHeldCount(await db.fee_payments.toArray()),
    [],
  );
  const count = local ?? server?.count;
  if (count === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Held payments"
      icon={PauseCircleIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/fees/held"
      footerLabel="Review held payments"
    >
      <StatValue
        value={String(count)}
        tone={count > 0 ? "amber" : "default"}
        caption={
          count > 0 ? "payments awaiting review" : "none awaiting review"
        }
      />
    </WidgetFrame>
  );
}

/* ---------------------------------- #10 ---------------------------------- */

export function BirthdaysWidget({
  server,
  today,
}: {
  server?: BirthdayItem[];
  today: CivilDate;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) => computeBirthdays(await db.students.toArray(), today),
    [today],
  );
  const items = mirror ? (local ?? server) : (server ?? local);
  if (items === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Upcoming birthdays"
      icon={CakeIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/students"
    >
      {items.length === 0 ? (
        <p className="py-6 text-sm text-muted-foreground">
          No student birthdays in the next 7 days.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-sm">
          {items.slice(0, 6).map((item) => (
            <li
              key={`${item.studentId}-${item.day}`}
              className="flex items-baseline justify-between gap-2"
            >
              <span className="truncate">{item.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {item.day === today
                  ? "today"
                  : formatCivil(asCivilDate(item.day), "medium")}
              </span>
            </li>
          ))}
          {items.length > 6 ? (
            <li className="text-xs text-muted-foreground">
              +{items.length - 6} more this week
            </li>
          ) : null}
        </ul>
      )}
    </WidgetFrame>
  );
}

/* ---------------------------------- #11 ---------------------------------- */

export function AnnouncementsWidget({
  server,
}: {
  server?: AnnouncementItem[];
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const now = useStableNow();
  const local = useMirrorValue(
    mirror,
    async (db) => computeAnnouncements(await db.announcements.toArray(), now),
    [now],
  );
  const items = mirror ? (local ?? server) : (server ?? local);
  if (items === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Recent announcements"
      icon={MegaphoneIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/announcements"
      footerLabel="All announcements"
    >
      {items.length === 0 ? (
        <p className="py-6 text-sm text-muted-foreground">
          Nothing published yet — announcements you publish will appear here.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-sm">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-baseline justify-between gap-2"
            >
              <span className="truncate">{item.title}</span>
              {item.publishedAt !== null ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatDistanceToNowStrict(Date.parse(item.publishedAt), {
                    addSuffix: true,
                  })}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </WidgetFrame>
  );
}
