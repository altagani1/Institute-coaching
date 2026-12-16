import { Suspense } from "react";
import { redirect } from "next/navigation";

import { PLATFORM_HOME } from "@/lib/auth-routes";
import { asCivilDate } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { dashboardGridFor, quickActionsFor, type WidgetKey } from "@/features/dashboard/grid";
import {
  getAttendanceToday,
  getBirthdays,
  getCollectionTrend,
  getDashboardContext,
  getExpenseBreakdown,
  getHeldCount,
  getMonthlyCollection,
  getMonthlyExpenses,
  getOwnStudentCount,
  getPendingFees,
  getRecentAnnouncements,
  getStudentCount,
  getTeacherCount,
  type DashboardContext,
} from "@/features/dashboard/queries";
import {
  CollectionTrendWidget,
  ExpenseBreakdownWidget,
} from "@/features/dashboard/components/finance-charts";
import {
  AnnouncementsWidget,
  AttendanceTodayWidget,
  BirthdaysWidget,
  HeldPaymentsWidget,
} from "@/features/dashboard/components/operational-widgets";
import { QuickActionsRow } from "@/features/dashboard/components/quick-actions";
import {
  MonthlyCollectionWidget,
  MonthlyExpensesWidget,
  PendingFeesWidget,
  StudentsWidget,
  TeachersWidget,
} from "@/features/dashboard/components/stat-widgets";
import { SyncHealthStrip } from "@/features/dashboard/components/sync-health-strip";
import { UpcomingTestsWidget } from "@/features/dashboard/components/upcoming-tests-widget";
import { WidgetSkeleton } from "@/features/dashboard/components/widget-frame";

/**
 * Role-composed dashboard (07 §6.2–§6.4, ADR-5 row 1): the grid is decided
 * SERVER-SIDE from grid.ts — widgets a role cannot read are never rendered.
 * Each widget is its own async server component inside `<Suspense>`, so the
 * page streams skeletons instantly and every `'use cache'` widget resolves
 * independently. Session values are resolved ONCE here (getDashboardContext,
 * outside every cached scope) and passed down as serializable args.
 */

/* -------------------------------------------------------------------------- *
 * Per-widget async loaders (each = one Suspense hole)
 * -------------------------------------------------------------------------- */

async function StudentsLoader({ ctx }: { ctx: DashboardContext }) {
  const server =
    ctx.teacherGroups === null
      ? await getStudentCount(ctx.instituteId)
      : await getOwnStudentCount(ctx.instituteId, ctx.teacherGroups);
  return <StudentsWidget server={server} groups={ctx.teacherGroups} />;
}

async function TeachersLoader({ ctx }: { ctx: DashboardContext }) {
  return <TeachersWidget server={await getTeacherCount(ctx.instituteId)} />;
}

async function MonthlyCollectionLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getMonthlyCollection(
    ctx.instituteId,
    ctx.monthKey,
    ctx.prevMonthKey,
    ctx.timezone,
  );
  return (
    <MonthlyCollectionWidget
      server={server}
      monthKey={ctx.monthKey}
      prevMonthKey={ctx.prevMonthKey}
      timezone={ctx.timezone}
    />
  );
}

async function MonthlyExpensesLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getMonthlyExpenses(
    ctx.instituteId,
    ctx.monthKey,
    ctx.prevMonthKey,
  );
  return (
    <MonthlyExpensesWidget
      server={server}
      monthKey={ctx.monthKey}
      prevMonthKey={ctx.prevMonthKey}
    />
  );
}

async function PendingFeesLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getPendingFees(
    ctx.instituteId,
    ctx.monthKey,
    ctx.prevMonthKey,
  );
  return (
    <PendingFeesWidget
      server={server}
      monthKey={ctx.monthKey}
      prevMonthKey={ctx.prevMonthKey}
    />
  );
}

async function CollectionTrendLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getCollectionTrend(
    ctx.instituteId,
    ctx.trendMonths,
    ctx.timezone,
  );
  return (
    <CollectionTrendWidget
      server={server}
      months={ctx.trendMonths}
      timezone={ctx.timezone}
    />
  );
}

async function ExpenseBreakdownLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getExpenseBreakdown(ctx.instituteId, ctx.monthKey);
  return <ExpenseBreakdownWidget server={server} monthKey={ctx.monthKey} />;
}

async function AttendanceTodayLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getAttendanceToday(
    ctx.instituteId,
    ctx.today,
    ctx.teacherGroups,
  );
  return (
    <AttendanceTodayWidget
      server={server}
      date={asCivilDate(ctx.today)}
      groups={ctx.teacherGroups}
    />
  );
}

async function HeldPaymentsLoader({ ctx }: { ctx: DashboardContext }) {
  return <HeldPaymentsWidget server={await getHeldCount(ctx.instituteId)} />;
}

async function BirthdaysLoader({ ctx }: { ctx: DashboardContext }) {
  const server = await getBirthdays(ctx.instituteId, ctx.today);
  return <BirthdaysWidget server={server} today={asCivilDate(ctx.today)} />;
}

async function AnnouncementsLoader({ ctx }: { ctx: DashboardContext }) {
  return (
    <AnnouncementsWidget
      server={await getRecentAnnouncements(ctx.instituteId)}
    />
  );
}

function widgetFor(key: WidgetKey, ctx: DashboardContext): React.ReactNode {
  switch (key) {
    case "students":
      return <StudentsLoader ctx={ctx} />;
    case "teachers":
      return <TeachersLoader ctx={ctx} />;
    case "monthly-collection":
      return <MonthlyCollectionLoader ctx={ctx} />;
    case "monthly-expenses":
      return <MonthlyExpensesLoader ctx={ctx} />;
    case "pending-fees":
      return <PendingFeesLoader ctx={ctx} />;
    case "collection-trend":
      return <CollectionTrendLoader ctx={ctx} />;
    case "expense-breakdown":
      return <ExpenseBreakdownLoader ctx={ctx} />;
    case "attendance-today":
      return <AttendanceTodayLoader ctx={ctx} />;
    case "held-payments":
      return <HeldPaymentsLoader ctx={ctx} />;
    case "birthdays":
      return <BirthdaysLoader ctx={ctx} />;
    case "announcements":
      return <AnnouncementsLoader ctx={ctx} />;
    case "upcoming-tests":
      return <UpcomingTestsWidget />;
    // Composed directly by DashboardScreen, not through the row grids.
    case "quick-actions":
    case "sync-health":
      return null;
  }
}

function WidgetRow({
  keys,
  ctx,
  className,
  skeletonLines,
}: {
  keys: WidgetKey[];
  ctx: DashboardContext;
  className: string;
  skeletonLines?: number;
}) {
  if (keys.length === 0) return null;
  return (
    <div className={className}>
      {keys.map((key) => (
        <Suspense key={key} fallback={<WidgetSkeleton lines={skeletonLines} />}>
          {widgetFor(key, ctx)}
        </Suspense>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Screen
 * -------------------------------------------------------------------------- */

export async function DashboardScreen() {
  let ctx: DashboardContext;
  try {
    ctx = await getDashboardContext();
  } catch (error) {
    // The layout guard normally redirects first, but this hole renders
    // concurrently — translate the DAL's typed errors the same way.
    if (error instanceof AppError && error.code === "AUTH_UNAUTHENTICATED") {
      redirect("/login");
    }
    if (error instanceof AppError && error.code === "TENANT_NO_CONTEXT") {
      redirect(PLATFORM_HOME);
    }
    throw error;
  }

  const grid = dashboardGridFor(ctx.role);
  return (
    <div className="flex flex-col gap-4">
      <QuickActionsRow actions={quickActionsFor(ctx.role)} />
      <WidgetRow
        keys={grid.stats}
        ctx={ctx}
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      />
      <WidgetRow
        keys={grid.charts}
        ctx={ctx}
        className="grid grid-cols-1 gap-4 lg:grid-cols-2"
        skeletonLines={6}
      />
      <WidgetRow
        keys={grid.operational}
        ctx={ctx}
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3"
        skeletonLines={4}
      />
      {grid.syncHealth ? <SyncHealthStrip /> : null}
    </div>
  );
}

/** Instant static-shell fallback for the whole dashboard hole. */
export function DashboardSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <WidgetSkeleton key={i} />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <WidgetSkeleton lines={6} />
        <WidgetSkeleton lines={6} />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 3 }, (_, i) => (
          <WidgetSkeleton key={i} lines={4} />
        ))}
      </div>
    </div>
  );
}
