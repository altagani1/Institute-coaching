"use client";

import * as React from "react";

import { todayInZone } from "@/lib/dates";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";
import {
  dashboardGridFor,
  quickActionsFor,
  type WidgetKey,
} from "@/features/dashboard/grid";
import {
  monthKeyOfCivil,
  previousMonthKey,
  trailingMonthKeys,
} from "@/features/dashboard/mirror-compute";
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
 * The dashboard's OFFLINE view (05 §1.4 route map entry, 05 §8 row 7):
 * rendered by the /shell document, where no server exists to feed the
 * `'use cache'` widget loaders. Composes the SAME role grid (grid.ts) and
 * the SAME client widget components as the online DashboardScreen — each
 * widget's `server` prop is simply absent, so it renders its Dexie-mirror
 * recompute with the "as of last sync" badge (07 §6.2 (b)) or a skeleton
 * until the live query resolves. No forked widget implementations.
 *
 * Context values (today / month keys / timezone) are derived client-side
 * with the same helpers queries.ts uses (mirror-compute month keys); the
 * teacher's own-scope narrowing is left to the mirror itself — a teacher's
 * pull bucket only contains assigned groups (sync-decision §5), so the
 * institute-wide computations already operate on own-scope rows.
 */

const DEFAULT_TIMEZONE = "Asia/Karachi";

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : "";

export function DashboardOffline() {
  const ctx = useSyncContext();

  const session = useLiveData(
    async () =>
      ctx === null ? null : ((await getOfflineSession(ctx.db)) ?? null),
    [ctx?.db.name],
  );
  const timezone =
    useLiveData(async () => {
      if (ctx === null) return undefined;
      const rows = await ctx.db.institute_settings.toArray();
      const zone = textOf(rows[0]?.["timezone"]);
      return zone === "" ? DEFAULT_TIMEZONE : zone;
    }, [ctx?.db.name]) ?? DEFAULT_TIMEZONE;

  if (session === undefined || session === null) {
    // Loading — or no offline session, in which case the shell router has
    // already swapped to the sign-in explainer above this component. (NOT
    // dashboard-screen's DashboardSkeleton: that file is server-only.)
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <WidgetSkeleton key={i} />
        ))}
      </div>
    );
  }

  const role = session.role;
  const grid = dashboardGridFor(role);
  const today = todayInZone(timezone);
  const monthKey = monthKeyOfCivil(today);
  const prevMonthKey = previousMonthKey(today);
  const trendMonths = trailingMonthKeys(today, 6);

  const widgetFor = (key: WidgetKey): React.ReactNode => {
    switch (key) {
      case "students":
        // Teacher mirrors are pre-scoped to assigned groups (see doc above).
        return <StudentsWidget groups={null} />;
      case "teachers":
        return <TeachersWidget />;
      case "monthly-collection":
        return (
          <MonthlyCollectionWidget
            monthKey={monthKey}
            prevMonthKey={prevMonthKey}
            timezone={timezone}
          />
        );
      case "monthly-expenses":
        return (
          <MonthlyExpensesWidget
            monthKey={monthKey}
            prevMonthKey={prevMonthKey}
          />
        );
      case "pending-fees":
        return (
          <PendingFeesWidget monthKey={monthKey} prevMonthKey={prevMonthKey} />
        );
      case "collection-trend":
        return <CollectionTrendWidget months={trendMonths} timezone={timezone} />;
      case "expense-breakdown":
        return <ExpenseBreakdownWidget monthKey={monthKey} />;
      case "attendance-today":
        return <AttendanceTodayWidget date={today} groups={null} />;
      case "held-payments":
        return <HeldPaymentsWidget />;
      case "birthdays":
        return <BirthdaysWidget today={today} />;
      case "announcements":
        return <AnnouncementsWidget />;
      case "upcoming-tests":
        return <UpcomingTestsWidget />;
      // Composed directly below, not through the row grids.
      case "quick-actions":
      case "sync-health":
        return null;
    }
  };

  const row = (
    keys: WidgetKey[],
    className: string,
    skeletonLines?: number,
  ): React.ReactNode =>
    keys.length === 0 ? null : (
      <div className={className}>
        {keys.map((key) => (
          <React.Suspense
            key={key}
            fallback={<WidgetSkeleton lines={skeletonLines} />}
          >
            {widgetFor(key)}
          </React.Suspense>
        ))}
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <QuickActionsRow actions={quickActionsFor(role)} />
      {row(grid.stats, "grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4")}
      {row(grid.charts, "grid grid-cols-1 gap-4 lg:grid-cols-2", 6)}
      {row(
        grid.operational,
        "grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3",
        4,
      )}
      {grid.syncHealth ? <SyncHealthStrip /> : null}
    </div>
  );
}
