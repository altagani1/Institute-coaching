import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  hasPermission,
  RESOURCES,
  ROLE_PERMISSIONS,
  type Role,
} from "@/lib/permissions";

describe("catalog shape", () => {
  it("has the 15 ADR-10 modules plus the three platform resources", () => {
    expect(RESOURCES).toHaveLength(18);
    expect(RESOURCES).toContain("question-bank");
    expect(RESOURCES).toContain("institutes");
    expect(RESOURCES).toContain("institute-admins");
    expect(RESOURCES).toContain("institute-users");
    expect(ACTIONS).toEqual(["create", "read", "update", "delete", "approve"]);
  });

  it("every entry is a well-formed resource:action string with no duplicates", () => {
    for (const permissions of Object.values(ROLE_PERMISSIONS)) {
      expect(new Set(permissions).size).toBe(permissions.length);
      for (const permission of permissions) {
        const [resource, action] = permission.split(":");
        expect(RESOURCES).toContain(resource);
        expect(ACTIONS).toContain(action);
      }
    }
  });
});

describe("ADR-5 matrix rows", () => {
  it("admin: full CRUDA on students and fees; approve on attendance/marks", () => {
    expect(hasPermission("admin", "students:delete")).toBe(true);
    expect(hasPermission("admin", "students:approve")).toBe(true);
    expect(hasPermission("admin", "fees:approve")).toBe(true);
    expect(hasPermission("admin", "attendance:approve")).toBe(true);
    expect(hasPermission("admin", "marks:approve")).toBe(true);
  });

  it("admin negatives: no attendance:delete (ADR-6), no marks:create, no platform access", () => {
    expect(hasPermission("admin", "attendance:delete")).toBe(false);
    expect(hasPermission("admin", "marks:create")).toBe(false);
    expect(hasPermission("admin", "marks:delete")).toBe(false);
    expect(hasPermission("admin", "teachers:approve")).toBe(false);
    expect(hasPermission("admin", "institutes:read")).toBe(false);
    expect(hasPermission("admin", "institute-admins:create")).toBe(false);
    expect(hasPermission("admin", "portal:update")).toBe(false);
  });

  it("teacher: base permissions for own-scoped rows (scoping is data-driven)", () => {
    expect(hasPermission("teacher", "attendance:create")).toBe(true);
    expect(hasPermission("teacher", "attendance:update")).toBe(true);
    expect(hasPermission("teacher", "question-bank:delete")).toBe(true);
    expect(hasPermission("teacher", "marks:create")).toBe(true);
    expect(hasPermission("teacher", "test-sessions:create")).toBe(true);
    expect(hasPermission("teacher", "students:read")).toBe(true);
    expect(hasPermission("teacher", "portal:read")).toBe(true);
  });

  it("teacher negatives: no fees or expenses at all, no approvals, no student writes", () => {
    for (const action of ACTIONS) {
      expect(hasPermission("teacher", `fees:${action}`)).toBe(false);
      expect(hasPermission("teacher", `expenses:${action}`)).toBe(false);
    }
    expect(hasPermission("teacher", "attendance:approve")).toBe(false);
    expect(hasPermission("teacher", "marks:approve")).toBe(false);
    expect(hasPermission("teacher", "test-sessions:approve")).toBe(false);
    expect(hasPermission("teacher", "test-sessions:delete")).toBe(false);
    expect(hasPermission("teacher", "students:create")).toBe(false);
    expect(hasPermission("teacher", "teachers:update")).toBe(false);
    expect(hasPermission("teacher", "announcements:create")).toBe(false);
  });

  it("receptionist: student admission (CRU), fee collection (CR), attendance CRU", () => {
    expect(hasPermission("receptionist", "students:create")).toBe(true);
    expect(hasPermission("receptionist", "students:update")).toBe(true);
    expect(hasPermission("receptionist", "fees:create")).toBe(true);
    expect(hasPermission("receptionist", "fees:read")).toBe(true);
    expect(hasPermission("receptionist", "attendance:update")).toBe(true);
    expect(hasPermission("receptionist", "expenses:create")).toBe(true);
    expect(hasPermission("receptionist", "announcements:create")).toBe(true);
    expect(hasPermission("receptionist", "test-sessions:read")).toBe(true);
  });

  it("receptionist negatives: no delete anywhere, no fees:approve (cannot void), no question bank or portal", () => {
    for (const resource of RESOURCES) {
      expect(hasPermission("receptionist", `${resource}:delete`)).toBe(false);
    }
    expect(hasPermission("receptionist", "fees:approve")).toBe(false);
    expect(hasPermission("receptionist", "fees:update")).toBe(false);
    expect(hasPermission("receptionist", "students:approve")).toBe(false);
    expect(hasPermission("receptionist", "question-bank:read")).toBe(false);
    expect(hasPermission("receptionist", "portal:read")).toBe(false);
    expect(hasPermission("receptionist", "marks:update")).toBe(false);
  });

  it("super_admin: platform permissions only — tenant access is impersonation-only", () => {
    expect(hasPermission("super_admin", "institutes:create")).toBe(true);
    expect(hasPermission("super_admin", "institutes:delete")).toBe(true);
    expect(hasPermission("super_admin", "institute-admins:create")).toBe(true);
    expect(hasPermission("super_admin", "institute-admins:read")).toBe(true);
    expect(hasPermission("super_admin", "institute-users:create")).toBe(true);
    expect(hasPermission("super_admin", "institute-users:update")).toBe(true);
    expect(hasPermission("super_admin", "institute-users:delete")).toBe(true);
    // No standing per-tenant grants (matrix column is 'I'):
    expect(hasPermission("super_admin", "students:read")).toBe(false);
    expect(hasPermission("super_admin", "fees:approve")).toBe(false);
    expect(hasPermission("super_admin", "dashboard:read")).toBe(false);
    expect(hasPermission("super_admin", "attendance:read")).toBe(false);
  });

  it("no tenant role holds platform permissions", () => {
    const tenantRoles: Role[] = ["admin", "teacher", "receptionist"];
    const platformResources = [
      "institutes",
      "institute-admins",
      "institute-users",
    ] as const;
    for (const role of tenantRoles) {
      for (const resource of platformResources) {
        for (const action of ACTIONS) {
          expect(hasPermission(role, `${resource}:${action}`)).toBe(false);
        }
      }
    }
  });
});
