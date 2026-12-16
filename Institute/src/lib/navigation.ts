import type { Route } from "next";
import type { LucideIcon } from "lucide-react";
import {
  BellIcon,
  BookOpenIcon,
  CalendarCheckIcon,
  CalendarRangeIcon,
  ChartColumnIcon,
  ClipboardListIcon,
  FileQuestionIcon,
  GraduationCapIcon,
  HomeIcon,
  LayoutDashboardIcon,
  MegaphoneIcon,
  ReceiptTextIcon,
  SchoolIcon,
  UsersIcon,
  WalletIcon,
} from "lucide-react";

import { hasPermission, type Permission, type Role } from "@/lib/permissions";

/**
 * Typed sidebar/command-palette navigation config (06 §10.1). Items carry
 * ADR-5 catalog permissions; render surfaces filter with `filterNavGroups`
 * against the session's role (UI hiding only — the DAL re-checks every
 * request, ADR-5).
 */
export type NavItem = {
  label: string;
  href: Route; // typedRoutes
  icon: LucideIcon;
  permission: Permission;
  /** Class-B routes work offline; Class-A items render disabled with an
   * "online" badge when disconnected (06 §2.1, §10.1). */
  offlineCapable: boolean;
  /**
   * Optional role narrowing ON TOP of the permission (07 §7): the teacher
   * sidebar centers on the portal — admin-oriented module screens hide for
   * teachers even where the base permission exists (e.g. `dashboard:read`),
   * and portal items are teacher-only (admins oversee through module
   * screens, matrix row 15). Omitted = every role holding the permission.
   */
  roles?: readonly Role[];
  children?: NavItem[];
};

export type NavGroup = {
  label: string;
  items: NavItem[];
};

/** Roles that navigate the module screens directly (not through the portal). */
const STAFF: readonly Role[] = ["admin", "receptionist"];

/** Portal items are teacher-only (07 §7; matrix row 15 — receptionist none,
 * admin oversight happens in the module screens, not here). */
const TEACHER: readonly Role[] = ["teacher"];

export const NAV_GROUPS: NavGroup[] = [
  {
    label: "My Portal",
    items: [
      {
        label: "Portal home",
        href: "/portal",
        icon: HomeIcon,
        permission: "portal:read",
        offlineCapable: true,
        roles: TEACHER,
      },
      {
        label: "My students",
        href: "/portal/students",
        icon: GraduationCapIcon,
        permission: "portal:read",
        offlineCapable: true,
        roles: TEACHER,
      },
      {
        label: "Attendance",
        href: "/portal/attendance",
        icon: CalendarCheckIcon,
        permission: "portal:read",
        offlineCapable: true,
        roles: TEACHER,
      },
      {
        label: "Tests & marks",
        href: "/portal/tests",
        icon: ClipboardListIcon,
        permission: "portal:read",
        offlineCapable: true,
        roles: TEACHER,
      },
      {
        label: "Salary",
        href: "/portal/salary",
        icon: WalletIcon,
        permission: "portal:read",
        offlineCapable: true,
        roles: TEACHER,
      },
    ],
  },
  {
    label: "Overview",
    items: [
      {
        label: "Dashboard",
        href: "/dashboard",
        icon: LayoutDashboardIcon,
        permission: "dashboard:read",
        offlineCapable: true,
        roles: STAFF,
      },
    ],
  },
  {
    label: "People",
    items: [
      {
        label: "Students",
        href: "/students",
        icon: GraduationCapIcon,
        permission: "students:read",
        offlineCapable: true,
        roles: STAFF,
      },
      {
        label: "Teachers",
        href: "/teachers",
        icon: UsersIcon,
        permission: "teachers:read",
        offlineCapable: true,
        roles: STAFF,
      },
    ],
  },
  {
    label: "Academics",
    items: [
      {
        label: "Classes",
        href: "/classes",
        icon: SchoolIcon,
        permission: "classes:read",
        offlineCapable: true,
        roles: STAFF,
      },
      {
        label: "Subjects",
        href: "/subjects",
        icon: BookOpenIcon,
        permission: "subjects:read",
        offlineCapable: true,
        roles: STAFF,
      },
      {
        label: "Attendance",
        href: "/attendance",
        icon: CalendarCheckIcon,
        permission: "attendance:read",
        offlineCapable: true,
        roles: STAFF,
      },
    ],
  },
  {
    label: "Finance",
    items: [
      {
        label: "Fees",
        href: "/fees",
        icon: WalletIcon,
        permission: "fees:read",
        offlineCapable: true,
      },
      {
        label: "Expenses",
        href: "/expenses",
        icon: ReceiptTextIcon,
        permission: "expenses:read",
        offlineCapable: true,
      },
    ],
  },
  {
    label: "Assessment",
    items: [
      {
        label: "Question Bank",
        href: "/question-bank",
        icon: FileQuestionIcon,
        permission: "question-bank:read",
        offlineCapable: false,
      },
      {
        label: "Test Sessions",
        href: "/test-sessions",
        icon: CalendarRangeIcon,
        permission: "test-sessions:read",
        offlineCapable: false,
        roles: STAFF,
      },
      {
        label: "Marks",
        href: "/marks",
        icon: ClipboardListIcon,
        permission: "marks:read",
        offlineCapable: true,
        roles: STAFF,
      },
    ],
  },
  {
    label: "Communication",
    items: [
      {
        label: "Announcements",
        href: "/announcements",
        icon: MegaphoneIcon,
        permission: "announcements:read",
        offlineCapable: true,
      },
      {
        label: "Notifications",
        href: "/notifications",
        icon: BellIcon,
        permission: "notifications:read",
        offlineCapable: false,
      },
    ],
  },
  {
    label: "Insights",
    items: [
      {
        label: "Reports",
        href: "/reports",
        icon: ChartColumnIcon,
        permission: "reports:read",
        offlineCapable: false,
      },
    ],
  },
];

/** Flat list of every nav item (groups and children). */
export function flattenNavItems(groups: NavGroup[] = NAV_GROUPS): NavItem[] {
  return groups.flatMap((group) =>
    group.items.flatMap((item) => [item, ...(item.children ?? [])]),
  );
}

/**
 * Permission-filtered nav for a role (ADR-5 catalog; isomorphic on purpose —
 * the server layout decides the role, the client shell renders the result,
 * and the same filter gates the offline shell in stage C). Groups whose
 * items are all filtered out disappear; children are filtered recursively.
 */
export function filterNavGroups(
  role: Role,
  groups: NavGroup[] = NAV_GROUPS,
): NavGroup[] {
  const filterItems = (items: NavItem[]): NavItem[] =>
    items
      .filter(
        (item) =>
          hasPermission(role, item.permission) &&
          (item.roles === undefined || item.roles.includes(role)),
      )
      .map((item) =>
        item.children === undefined
          ? item
          : { ...item, children: filterItems(item.children) },
      );

  return groups
    .map((group) => ({ ...group, items: filterItems(group.items) }))
    .filter((group) => group.items.length > 0);
}

/** True when `pathname` is the item's route or nested below it. */
export function isNavItemActive(item: NavItem, pathname: string): boolean {
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

export type Breadcrumb = {
  label: string;
  /** Present only when the crumb maps to a known route. */
  href?: Route;
};

function titleize(segment: string): string {
  return segment
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** Derive breadcrumbs from a pathname using nav labels where known. */
export function buildBreadcrumbs(pathname: string): Breadcrumb[] {
  const items = flattenNavItems();
  const segments = pathname.split("/").filter(Boolean);

  return segments.map((segment, index) => {
    const path = `/${segments.slice(0, index + 1).join("/")}`;
    const match = items.find((item) => item.href === path);
    return match
      ? { label: match.label, href: match.href }
      : { label: titleize(decodeURIComponent(segment)) };
  });
}
