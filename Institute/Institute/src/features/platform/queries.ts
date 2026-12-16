import "server-only";

import { headers } from "next/headers";
import { forbidden } from "next/navigation";
import type { Session } from "next-auth";

import { forbiddenError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { hasPermission, type Permission } from "@/lib/permissions";
import { requireSession } from "@/server/auth/session";
import { withPlatformTransaction, type PlatformContext } from "@/server/db/rls";

import { instituteUserRoleSchema, type InstituteUserRole } from "./schemas";

/**
 * Platform-console reads (ADR-2 super-admin model): every query runs inside
 * `withPlatformTransaction` (`SET LOCAL app.role = 'super_admin'`), which the
 * platform RLS policies honor. Class-A online-only surface (06 §2.1) — plain
 * dynamic RSC reads, no `'use cache'`: the console shows dozens of rows to a
 * handful of super admins, and provisioning must be read-your-own-writes.
 */

// ---------------------------------------------------------------------------
// Access gate
// ---------------------------------------------------------------------------

export interface PlatformAccess {
  session: Session;
  ctx: PlatformContext;
}

/**
 * Session → platform access (ADR-2): the caller must hold a genuine
 * `super_admin` session — during impersonation the token role reads `admin`,
 * so an impersonating super admin must stop first (the platform module is a
 * privileged surface, 04 §1.6). Throws typed `AppError`s; RSC surfaces use
 * `ensurePlatformAccess` to convert to interrupts.
 */
export async function requirePlatformAccess(
  permission: Permission,
): Promise<PlatformAccess> {
  const session = await requireSession();
  const { user } = session;
  if (user.role !== "super_admin" || user.onBehalfOf !== undefined) {
    throw forbiddenError(
      "The platform console requires a super admin session.",
    );
  }
  if (!hasPermission(user.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
  const requestId = (await headers()).get("x-request-id") ?? newId();
  return { session, ctx: { userId: user.id, requestId } };
}

/** RSC-surface variant: renders `src/app/forbidden.tsx` via `forbidden()`. */
export async function ensurePlatformAccess(
  permission: Permission,
): Promise<PlatformAccess> {
  try {
    return await requirePlatformAccess(permission);
  } catch {
    forbidden();
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface InstituteListRow {
  id: string;
  name: string;
  slug: string;
  status: "active" | "suspended" | "archived";
  studentCount: number;
  createdAt: Date;
}

/** Institutes list: name, slug, status, live student count, created. */
export async function listInstitutes(): Promise<InstituteListRow[]> {
  const { ctx } = await requirePlatformAccess("institutes:read");
  const rows = await withPlatformTransaction(ctx, (tx) =>
    tx.institute.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        createdAt: true,
        _count: {
          select: { students: { where: { deletedAt: null } } },
        },
      },
    }),
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    studentCount: row._count.students,
    createdAt: row.createdAt,
  }));
}

export interface InstituteUserRow {
  id: string;
  fullName: string;
  email: string;
  role: InstituteUserRole;
  status: "active" | "disabled";
  mustChangePassword: boolean;
  lastLoginAt: Date | null;
}

export interface InstituteDetail {
  id: string;
  name: string;
  slug: string;
  status: "active" | "suspended" | "archived";
  createdAt: Date;
  studentCount: number;
  userCount: number;
  settings: {
    timezone: string;
    locale: string;
    currency: string;
    academicYearStartMonth: number;
    billingDay: number;
    feeDueDay: number;
    attendanceBackdateLimitDays: number;
    aiEnabled: boolean;
  } | null;
  users: InstituteUserRow[];
}

/** Institute detail: settings snapshot + user list + headline counts. */
export async function getInstituteDetail(
  instituteId: string,
): Promise<InstituteDetail> {
  const { ctx } = await requirePlatformAccess("institutes:read");
  const institute = await withPlatformTransaction(ctx, (tx) =>
    tx.institute.findFirst({
      where: { id: instituteId, deletedAt: null },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        createdAt: true,
        settings: {
          select: {
            timezone: true,
            locale: true,
            currency: true,
            academicYearStartMonth: true,
            billingDay: true,
            feeDueDay: true,
            attendanceBackdateLimitDays: true,
            aiEnabled: true,
          },
        },
        users: {
          where: {
            role: { in: ["admin", "teacher", "receptionist"] },
            deletedAt: null,
          },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            fullName: true,
            email: true,
            role: true,
            status: true,
            mustChangePassword: true,
            lastLoginAt: true,
          },
        },
        _count: {
          select: {
            students: { where: { deletedAt: null } },
            users: { where: { deletedAt: null } },
          },
        },
      },
    }),
  );
  if (institute === null) {
    throw notFoundError("TENANT_NOT_FOUND", "Institute not found.");
  }
  return {
    id: institute.id,
    name: institute.name,
    slug: institute.slug,
    status: institute.status,
    createdAt: institute.createdAt,
    studentCount: institute._count.students,
    userCount: institute._count.users,
    settings: institute.settings,
    users: institute.users.map((user) => ({
      ...user,
      role: instituteUserRoleSchema.parse(user.role),
    })),
  };
}
