import type { Route } from "next";

import { hasPermission, type Permission, type Role } from "@/lib/permissions";

/**
 * Role-aware dashboard composition (07 §6.3/§6.4, ADR-5 row 1) — pure data,
 * unit-tested. The RSC shell composes the grid server-side from this module:
 * widgets a role cannot read are NOT RENDERED (not merely hidden), and the
 * client boundaries reuse the same per-widget offline metadata to decide
 * mirror-fallback vs hide when the device is offline.
 *
 * Role sets:
 * - admin: everything (matrix row 1 "full").
 * - receptionist: the 07 §6.3 limited operational set — total students,
 *   monthly collection, pending fees, today's attendance, announcements,
 *   quick actions.
 * - teacher: own-scope variant (no fee/expense data ever reaches a teacher —
 *   their pull bucket excludes it by construction, sync §5): my students,
 *   own-section attendance, announcements, upcoming tests, quick actions.
 */

export const WIDGET_KEYS = [
  "quick-actions",
  "students",
  "teachers",
  "monthly-collection",
  "monthly-expenses",
  "pending-fees",
  "collection-trend",
  "expense-breakdown",
  "attendance-today",
  "held-payments",
  "birthdays",
  "announcements",
  "upcoming-tests",
  "sync-health",
] as const;
export type WidgetKey = (typeof WIDGET_KEYS)[number];

/** The finance widgets a teacher must never see (role-composition test). */
export const FINANCE_WIDGETS: readonly WidgetKey[] = [
  "monthly-collection",
  "monthly-expenses",
  "pending-fees",
  "collection-trend",
  "expense-breakdown",
  "held-payments",
];

export interface DashboardGrid {
  /** Stat-card row (4/2/1 responsive columns). */
  stats: WidgetKey[];
  /** Charts row. */
  charts: WidgetKey[];
  /** Operational row (attendance, held, birthdays, announcements, tests). */
  operational: WidgetKey[];
  /** Admin-only device-local strip (pending outbox + last sync). */
  syncHealth: boolean;
}

export function dashboardGridFor(role: Role): DashboardGrid {
  switch (role) {
    case "admin":
      return {
        stats: [
          "students",
          "teachers",
          "monthly-collection",
          "monthly-expenses",
          "pending-fees",
        ],
        charts: ["collection-trend", "expense-breakdown"],
        operational: [
          "attendance-today",
          "held-payments",
          "birthdays",
          "announcements",
          "upcoming-tests",
        ],
        syncHealth: true,
      };
    case "receptionist":
      return {
        stats: ["students", "monthly-collection", "pending-fees"],
        charts: [],
        operational: ["attendance-today", "announcements"],
        syncHealth: false,
      };
    case "teacher":
      return {
        stats: ["students"],
        charts: [],
        operational: ["attendance-today", "announcements", "upcoming-tests"],
        syncHealth: false,
      };
    case "super_admin":
      // No tenant context (ADR-2) — the layout guard redirects before render.
      return { stats: [], charts: [], operational: [], syncHealth: false };
  }
}

/** Flat widget list (incl. the always-on quick actions row) — test surface. */
export function dashboardWidgetsFor(role: Role): WidgetKey[] {
  const grid = dashboardGridFor(role);
  const widgets: WidgetKey[] = [];
  if (grid.stats.length + grid.charts.length + grid.operational.length > 0) {
    widgets.push("quick-actions");
  }
  widgets.push(...grid.stats, ...grid.charts, ...grid.operational);
  if (grid.syncHealth) widgets.push("sync-health");
  return widgets;
}

/* -------------------------------------------------------------------------- *
 * Quick actions (07 §6.3 #13) — permission-filtered links to the real flows
 * -------------------------------------------------------------------------- */

export interface QuickAction {
  key: "record-payment" | "mark-attendance" | "new-admission" | "new-announcement";
  label: string;
  href: Route;
  permission: Permission;
}

export const QUICK_ACTIONS: readonly QuickAction[] = [
  {
    key: "record-payment",
    label: "Record payment",
    href: "/fees",
    permission: "fees:create",
  },
  {
    key: "mark-attendance",
    label: "Mark attendance",
    href: "/attendance",
    permission: "attendance:create",
  },
  {
    key: "new-admission",
    label: "New admission",
    href: "/students/new",
    permission: "students:create",
  },
  {
    key: "new-announcement",
    label: "New announcement",
    href: "/announcements",
    permission: "announcements:create",
  },
];

export function quickActionsFor(role: Role): QuickAction[] {
  return QUICK_ACTIONS.filter((action) =>
    hasPermission(role, action.permission),
  );
}
