import { describe, expect, it } from "vitest";

import {
  filterNavGroups,
  flattenNavItems,
  NAV_GROUPS,
} from "@/lib/navigation";
import { hasPermission, type Role } from "@/lib/permissions";

describe("filterNavGroups (ADR-5 permission-filtered nav)", () => {
  it("admin sees every configured item EXCEPT the teacher-only portal group (07 §7)", () => {
    const filtered = filterNavGroups("admin");
    const labels = filtered.map((group) => group.label);
    expect(labels).not.toContain("My Portal");
    const portalItems = NAV_GROUPS.find((g) => g.label === "My Portal")?.items ?? [];
    expect(flattenNavItems(filtered).length).toBe(
      flattenNavItems(NAV_GROUPS).length - portalItems.length,
    );
  });

  it("teacher's sidebar centers on the portal (07 §7): portal items in, admin module screens out", () => {
    const filtered = filterNavGroups("teacher");
    const groupLabels = filtered.map((group) => group.label);
    expect(groupLabels).not.toContain("Finance");
    const items = flattenNavItems(filtered).map((item) => item.label);
    expect(items).toEqual(
      expect.arrayContaining([
        "Portal home",
        "My students",
        "Attendance",
        "Tests & marks",
        "Salary",
        "Announcements",
        "Question Bank",
      ]),
    );
    // Admin-oriented module screens hide even where the base permission
    // exists (dashboard:read, students:read, marks:read, …).
    for (const hidden of [
      "Dashboard",
      "Students",
      "Teachers",
      "Classes",
      "Subjects",
      "Test Sessions",
      "Marks",
      "Fees",
      "Expenses",
    ]) {
      expect(items).not.toContain(hidden);
    }
    // The teacher's "Attendance" is the PORTAL route, not the module screen.
    const attendance = flattenNavItems(filtered).find(
      (item) => item.label === "Attendance",
    );
    expect(attendance?.href).toBe("/portal/attendance");
  });

  it("receptionist loses Question Bank and the portal but keeps Fees", () => {
    const items = flattenNavItems(filterNavGroups("receptionist")).map(
      (item) => item.label,
    );
    expect(items).not.toContain("Question Bank");
    expect(items).not.toContain("Portal home");
    expect(items).toEqual(expect.arrayContaining(["Fees", "Students"]));
  });

  it("super_admin gets an empty tenant nav (no standing tenant grants, ADR-2)", () => {
    expect(filterNavGroups("super_admin")).toEqual([]);
  });

  it("never emits an item the role lacks (permission AND role gate), and drops emptied groups", () => {
    const roles: Role[] = ["admin", "teacher", "receptionist", "super_admin"];
    for (const role of roles) {
      const filtered = filterNavGroups(role);
      for (const group of filtered) {
        expect(group.items.length).toBeGreaterThan(0);
      }
      for (const item of flattenNavItems(filtered)) {
        expect(hasPermission(role, item.permission)).toBe(true);
        if (item.roles !== undefined) {
          expect(item.roles).toContain(role);
        }
      }
    }
  });

  it("does not mutate the source config", () => {
    const before = JSON.stringify(
      NAV_GROUPS.map((g) => [g.label, g.items.map((i) => i.href)]),
    );
    filterNavGroups("teacher");
    const after = JSON.stringify(
      NAV_GROUPS.map((g) => [g.label, g.items.map((i) => i.href)]),
    );
    expect(after).toBe(before);
  });
});
