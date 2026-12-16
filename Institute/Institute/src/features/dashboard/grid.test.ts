import { describe, expect, it } from "vitest";

import {
  dashboardGridFor,
  dashboardWidgetsFor,
  FINANCE_WIDGETS,
  quickActionsFor,
  WIDGET_KEYS,
  type WidgetKey,
} from "@/features/dashboard/grid";

/**
 * Role composition (07 §6.3/§6.4, ADR-5 row 1): the grid decides
 * SERVER-SIDE which widgets exist per role — the binding assertions are
 * that no fee/expense widget can ever reach a teacher, and the
 * receptionist set matches the 07 §6.3 limited list.
 */
describe("dashboardGridFor", () => {
  const flatten = (role: Parameters<typeof dashboardGridFor>[0]): WidgetKey[] =>
    dashboardWidgetsFor(role);

  it("gives admin the full widget set", () => {
    const widgets = flatten("admin");
    const expected: WidgetKey[] = [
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
    ];
    expect(widgets).toEqual(expected);
    // Everything in the inventory is reachable by SOME role composition.
    for (const key of widgets) expect(WIDGET_KEYS).toContain(key);
  });

  it("teacher grid carries NO fee or expense widgets (own-scope variant)", () => {
    const widgets = flatten("teacher");
    for (const financeWidget of FINANCE_WIDGETS) {
      expect(widgets).not.toContain(financeWidget);
    }
    expect(widgets).toContain("attendance-today");
    expect(widgets).toContain("announcements");
    expect(widgets).toContain("upcoming-tests");
    expect(widgets).not.toContain("sync-health");
    expect(widgets).not.toContain("teachers");
  });

  it("receptionist gets the 07 §6.3 limited operational set", () => {
    expect(flatten("receptionist")).toEqual([
      "quick-actions",
      "students",
      "monthly-collection",
      "pending-fees",
      "attendance-today",
      "announcements",
    ]);
  });

  it("super_admin composes an empty grid (no tenant context, ADR-2)", () => {
    expect(flatten("super_admin")).toEqual([]);
    expect(dashboardGridFor("super_admin").syncHealth).toBe(false);
  });
});

describe("quickActionsFor", () => {
  it("filters by the static ADR-5 permission catalog", () => {
    expect(quickActionsFor("admin").map((a) => a.key)).toEqual([
      "record-payment",
      "mark-attendance",
      "new-admission",
      "new-announcement",
    ]);
    // Receptionist: fees:create, attendance:create, students:create,
    // announcements:create are all granted (matrix rows 2/6/7/9).
    expect(quickActionsFor("receptionist").map((a) => a.key)).toEqual([
      "record-payment",
      "mark-attendance",
      "new-admission",
      "new-announcement",
    ]);
    // Teacher: attendance only — no fees, no admissions, no announcements.
    expect(quickActionsFor("teacher").map((a) => a.key)).toEqual([
      "mark-attendance",
    ]);
    expect(quickActionsFor("super_admin")).toEqual([]);
  });
});
