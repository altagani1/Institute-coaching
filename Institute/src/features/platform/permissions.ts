import type { Permission } from "@/lib/permissions";

/**
 * Platform-module permission map (ADR-2/ADR-5, 03 §10 "platform"): the
 * console's server actions and queries gate on `institutes:*` /
 * `institute-admins:*`, which ONLY `super_admin` holds in the static
 * catalog — no tenant role can ever pass these checks.
 *
 * `startImpersonation` maps to `institutes:approve`: entering a tenant is
 * the platform module's elevated ("approve"-class) operation per ADR-2's
 * audited-impersonation policy.
 */
export const PLATFORM_PERMISSIONS = {
  listInstitutes: "institutes:read",
  createInstitute: "institutes:create",
  updateInstitute: "institutes:update",
  deactivateInstitute: "institutes:delete",
  impersonate: "institutes:approve",
  listInstituteAdmins: "institute-admins:read",
  provisionInstituteAdmin: "institute-admins:create",
  resetInstituteAdminPassword: "institute-admins:update",
} as const satisfies Record<string, Permission>;

export type PlatformOperation = keyof typeof PLATFORM_PERMISSIONS;
