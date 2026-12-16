/**
 * Static RBAC catalog (ADR-5): four fixed roles, `resource:action` strings,
 * role→permission map versioned in code. Isomorphic on purpose — the server
 * enforces it in the DAL/services; the client uses the same catalog to hide
 * unusable UI and to gate actions while offline.
 *
 * Ownership scoping ("(own)" cells in the matrix) is data-driven, not
 * string-encoded: a teacher's `attendance:update` is narrowed to their
 * assigned groups by the DAL via `teacher_assignments`. This catalog carries
 * only the base permission.
 */

export type Role = "super_admin" | "admin" | "teacher" | "receptionist";

export const ACTIONS = [
  "create",
  "read",
  "update",
  "delete",
  "approve",
] as const;
export type Action = (typeof ACTIONS)[number];

/** ADR-10 module keys + the platform resources (super-admin console). */
export const RESOURCES = [
  "classes",
  "subjects",
  "students",
  "teachers",
  "attendance",
  "fees",
  "expenses",
  "notifications",
  "dashboard",
  "announcements",
  "question-bank",
  "test-sessions",
  "marks",
  "portal",
  "reports",
  "institutes",
  "institute-admins",
  "institute-users",
] as const;
export type Resource = (typeof RESOURCES)[number];

export type Permission = `${Resource}:${Action}`;

/**
 * The ADR-5 permission matrix, transcribed row by row (matrix row numbers in
 * comments). Reminders from the ADR:
 * - super_admin holds NO standing per-tenant grants — tenant access is via
 *   audited impersonation (assuming admin's set at runtime). It holds only
 *   the platform permissions `institutes:*` / `institute-admins:*` /
 *   `institute-users:*`.
 * - There is no `attendance:delete` for anyone (ADR-6).
 * - Receptionist has no delete anywhere and no `fees:approve` (cannot void).
 */
export const ROLE_PERMISSIONS = {
  super_admin: [
    // Platform module (outside the tenant matrix): institute management and accounts.
    "institutes:create",
    "institutes:read",
    "institutes:update",
    "institutes:delete",
    "institutes:approve",
    "institute-admins:create",
    "institute-admins:read",
    "institute-admins:update",
    "institute-admins:delete",
    "institute-admins:approve",
    "institute-users:create",
    "institute-users:read",
    "institute-users:update",
    "institute-users:delete",
  ],
  admin: [
    // 1 Dashboard: R
    "dashboard:read",
    // 2 Students: C R U D A
    "students:create",
    "students:read",
    "students:update",
    "students:delete",
    "students:approve",
    // 3 Teachers: C R U D
    "teachers:create",
    "teachers:read",
    "teachers:update",
    "teachers:delete",
    // 4 Classes: C R U D
    "classes:create",
    "classes:read",
    "classes:update",
    "classes:delete",
    // 5 Subjects: C R U D
    "subjects:create",
    "subjects:read",
    "subjects:update",
    "subjects:delete",
    // 6 Attendance: C R U A (no delete by design, ADR-6)
    "attendance:create",
    "attendance:read",
    "attendance:update",
    "attendance:approve",
    // 7 Fees: C R U D A (A = approve discounts/waivers/receipt voids)
    "fees:create",
    "fees:read",
    "fees:update",
    "fees:delete",
    "fees:approve",
    // 8 Expenses: C R U D A (A = approve vouchers)
    "expenses:create",
    "expenses:read",
    "expenses:update",
    "expenses:delete",
    "expenses:approve",
    // 9 Announcements: C R U D A (A = approve scheduled send)
    "announcements:create",
    "announcements:read",
    "announcements:update",
    "announcements:delete",
    "announcements:approve",
    // 10 Question Bank: C R U D
    "question-bank:create",
    "question-bank:read",
    "question-bank:update",
    "question-bank:delete",
    // 11 Test Sessions: C R U D A (A = approve publish)
    "test-sessions:create",
    "test-sessions:read",
    "test-sessions:update",
    "test-sessions:delete",
    "test-sessions:approve",
    // 12 Marks: R U A (A = publish results)
    "marks:read",
    "marks:update",
    "marks:approve",
    // 13 Reports: R
    "reports:read",
    // 14 Notifications: C R U D
    "notifications:create",
    "notifications:read",
    "notifications:update",
    "notifications:delete",
    // 15 Teacher Portal: R (oversight)
    "portal:read",
  ],
  teacher: [
    // 1 Dashboard: R (own)
    "dashboard:read",
    // 2 Students: R (own)
    "students:read",
    // 3 Teachers: R (self)
    "teachers:read",
    // 4 Classes: R
    "classes:read",
    // 5 Subjects: R
    "subjects:read",
    // 6 Attendance: C R U (own)
    "attendance:create",
    "attendance:read",
    "attendance:update",
    // 7 Fees: — · 8 Expenses: —
    // 9 Announcements: R
    "announcements:read",
    // 10 Question Bank: C R U D (own subjects)
    "question-bank:create",
    "question-bank:read",
    "question-bank:update",
    "question-bank:delete",
    // 11 Test Sessions: C R U (own)
    "test-sessions:create",
    "test-sessions:read",
    "test-sessions:update",
    // 12 Marks: C R U (own)
    "marks:create",
    "marks:read",
    "marks:update",
    // 13 Reports: R (own)
    "reports:read",
    // 14 Notifications: R (own)
    "notifications:read",
    // 15 Teacher Portal: full (own data)
    "portal:create",
    "portal:read",
    "portal:update",
    "portal:delete",
    "portal:approve",
  ],
  receptionist: [
    // 1 Dashboard: R (limited widgets)
    "dashboard:read",
    // 2 Students: C R U
    "students:create",
    "students:read",
    "students:update",
    // 3 Teachers: R
    "teachers:read",
    // 4 Classes: R
    "classes:read",
    // 5 Subjects: R
    "subjects:read",
    // 6 Attendance: C R U (students only)
    "attendance:create",
    "attendance:read",
    "attendance:update",
    // 7 Fees: C R (no approve — cannot void payments)
    "fees:create",
    "fees:read",
    // 8 Expenses: C R
    "expenses:create",
    "expenses:read",
    // 9 Announcements: C R
    "announcements:create",
    "announcements:read",
    // 10 Question Bank: —
    // 11 Test Sessions: R
    "test-sessions:read",
    // 12 Marks: R
    "marks:read",
    // 13 Reports: R (fees/admissions)
    "reports:read",
    // 14 Notifications: C R
    "notifications:create",
    "notifications:read",
    // 15 Teacher Portal: —
  ],
} as const satisfies Record<Role, readonly Permission[]>;

const PERMISSION_SETS: Record<Role, ReadonlySet<Permission>> = {
  super_admin: new Set<Permission>(ROLE_PERMISSIONS.super_admin),
  admin: new Set<Permission>(ROLE_PERMISSIONS.admin),
  teacher: new Set<Permission>(ROLE_PERMISSIONS.teacher),
  receptionist: new Set<Permission>(ROLE_PERMISSIONS.receptionist),
};

/**
 * Base permission check. Ownership scoping and impersonation are enforced in
 * the DAL on top of this — a `true` here is necessary, never sufficient, for
 * a scoped action.
 */
export function hasPermission(role: Role, permission: Permission): boolean {
  return PERMISSION_SETS[role].has(permission);
}
