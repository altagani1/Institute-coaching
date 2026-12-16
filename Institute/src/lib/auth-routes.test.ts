import { describe, expect, it } from "vitest";

import {
  PLATFORM_HOME,
  PORTAL_HOME,
  roleHome,
  sanitizeNextPath,
} from "@/lib/auth-routes";

/**
 * Role landing (04 §3.1 + 07 §7): the ONE isomorphic helper behind the
 * proxy `/` redirect, the login Server Action and the change-password
 * bounce — teachers land on the portal, super admins on the platform
 * console, everyone else on the dashboard.
 */
describe("roleHome", () => {
  it("routes teachers to the portal (07 §7)", () => {
    expect(roleHome("teacher")).toBe(PORTAL_HOME);
    expect(roleHome("teacher")).toBe("/portal");
  });

  it("routes super_admin to the platform console", () => {
    expect(roleHome("super_admin")).toBe(PLATFORM_HOME);
  });

  it("routes admin and receptionist to the dashboard", () => {
    expect(roleHome("admin")).toBe("/dashboard");
    expect(roleHome("receptionist")).toBe("/dashboard");
  });

  it("falls back to the dashboard when the role is unknown (defensive)", () => {
    expect(roleHome(undefined)).toBe("/dashboard");
  });
});

describe("sanitizeNextPath (open-redirect guard)", () => {
  it("honors same-origin absolute paths only", () => {
    expect(sanitizeNextPath("/portal/salary")).toBe("/portal/salary");
    expect(sanitizeNextPath("https://evil.example")).toBeUndefined();
    expect(sanitizeNextPath("//evil.example")).toBeUndefined();
    expect(sanitizeNextPath("/login")).toBeUndefined();
  });
});
