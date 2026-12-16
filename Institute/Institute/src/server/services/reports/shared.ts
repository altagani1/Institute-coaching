import { z } from "zod";

import {
  addDaysCivil,
  asCivilDate,
  formatCivil,
  isValidCivilDate,
  monthRange,
  todayInZone,
  type CivilDate,
} from "@/lib/dates";
import { AppError, forbiddenError } from "@/lib/errors";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  loadTeacherScope,
  type TeacherScope,
} from "@/server/dal/teacher-scope";
import {
  civilToDbDate,
  dbDateToCivil,
} from "@/server/services/fees/billing-shared";

/**
 * Shared plumbing for the report resolvers (08 §7): parameter schema
 * primitives (civil dates, month keys), month/window arithmetic, teacher
 * own-scope loading (ADR-5 "(own)" cells — the parameter is a convenience,
 * never an authority; every resolver re-derives scope server-side), and the
 * institute letterhead metadata for PDF output.
 *
 * Resolvers are plain tenant queries — `'use cache'` wrappers live in
 * `src/features/reports/queries.ts` for the screens; export file responses
 * are never cached (03 §4.2).
 */

export { civilToDbDate, dbDateToCivil };

/* -------------------------------------------------------------------------- *
 * Param schema primitives
 * -------------------------------------------------------------------------- */

export const CivilDateParam = z
  .string()
  .refine(isValidCivilDate, "Expected a YYYY-MM-DD date")
  .transform((value) => asCivilDate(value));

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/** `'YYYY-MM'` month key (institute-local months, ADR-8). */
export const MonthParam = z.string().regex(MONTH_KEY, "Expected YYYY-MM");
export type MonthKey = string;

export const UuidParam = z.uuid();

/** 08 §7.1: ranges beyond this many days must be narrowed. */
const MAX_RANGE_DAYS = 400;

export function assertRange(from: CivilDate, to: CivilDate): void {
  if (from > to) {
    throw new AppError(
      "VAL_INVALID_INPUT",
      "'from' must not be after 'to'.",
      400,
    );
  }
  const days =
    (civilToDbDate(to).getTime() - civilToDbDate(from).getTime()) / 86_400_000;
  if (days > MAX_RANGE_DAYS) {
    throw new AppError(
      "RPT_RANGE_TOO_LARGE",
      `Date range exceeds ${MAX_RANGE_DAYS} days — narrow the range.`,
      400,
      { details: { maxRangeDays: MAX_RANGE_DAYS } },
    );
  }
}

/* -------------------------------------------------------------------------- *
 * Month arithmetic ('YYYY-MM' keys)
 * -------------------------------------------------------------------------- */

export function monthStartCivil(monthKey: MonthKey): CivilDate {
  return asCivilDate(`${monthKey}-01`);
}

export function monthWindow(monthKey: MonthKey): {
  start: CivilDate;
  end: CivilDate;
} {
  return monthRange(monthStartCivil(monthKey));
}

export function monthKeyOf(civil: CivilDate): MonthKey {
  return civil.slice(0, 7);
}

export function nextMonthKey(monthKey: MonthKey): MonthKey {
  return monthKeyOf(addDaysCivil(monthWindow(monthKey).end, 1));
}

export function previousMonthKey(monthKey: MonthKey): MonthKey {
  return monthKeyOf(addDaysCivil(monthStartCivil(monthKey), -1));
}

/** Inclusive ascending month keys; capped to keep exports bounded. */
export function monthKeysBetween(from: MonthKey, to: MonthKey): MonthKey[] {
  if (from > to) {
    throw new AppError(
      "VAL_INVALID_INPUT",
      "'from' month must not be after 'to'.",
      400,
    );
  }
  const keys: MonthKey[] = [];
  for (let cursor = from; cursor <= to; cursor = nextMonthKey(cursor)) {
    keys.push(cursor);
    if (keys.length > 36) {
      throw new AppError(
        "RPT_RANGE_TOO_LARGE",
        "Month range exceeds 36 months — narrow the range.",
        400,
        { details: { maxMonths: 36 } },
      );
    }
  }
  return keys;
}

export function monthLabel(monthKey: MonthKey): string {
  return new Intl.DateTimeFormat("en-PK", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(civilToDbDate(monthStartCivil(monthKey)));
}

export function civilLabel(civil: CivilDate): string {
  return formatCivil(civil, "medium");
}

/** Widened instant range covering a civil window in ANY IANA offset (ADR-8). */
export function widenedInstantRange(
  startCivil: CivilDate,
  endCivil: CivilDate,
): { gte: Date; lt: Date } {
  return {
    gte: new Date(`${addDaysCivil(startCivil, -1)}T00:00:00.000Z`),
    lt: new Date(`${addDaysCivil(endCivil, 2)}T00:00:00.000Z`),
  };
}

/* -------------------------------------------------------------------------- *
 * Tenant read plumbing
 * -------------------------------------------------------------------------- */

/** One read transaction per resolver — the caller's real TenantContext. */
export function withReportRead<T>(
  ctx: TenantContext,
  fn: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  return withTenantTransaction(ctx, fn);
}

export interface InstituteMeta {
  name: string;
  timezone: string;
  today: CivilDate;
}

/** Letterhead + timezone context for report headers/footers. */
export async function loadInstituteMeta(
  ctx: TenantContext,
): Promise<InstituteMeta> {
  return withReportRead(ctx, async (tx) => {
    const [institute, settings] = await Promise.all([
      tx.institute.findFirst({ select: { name: true } }),
      tx.instituteSettings.findFirst({ select: { timezone: true } }),
    ]);
    const timezone = settings?.timezone ?? "Asia/Karachi";
    return {
      name: institute?.name ?? "Institute",
      timezone,
      today: todayInZone(timezone),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Teacher own-scope (ADR-5 row 13: teacher R own)
 * -------------------------------------------------------------------------- */

/** `null` for non-teacher roles (their scope is permission-, not data-based). */
export async function loadScopeForRole(
  tx: TenantTransaction,
  ctx: TenantContext,
): Promise<TeacherScope | null> {
  if (ctx.role !== "teacher") return null;
  return loadTeacherScope(tx, ctx.userId);
}

/** Prisma OR predicate over a teacher's (class, section, batch) groups. */
export function scopeGroupFilter(
  scope: TeacherScope,
): { classId: string; sectionId: string; batchId: string }[] {
  const seen = new Map<
    string,
    { classId: string; sectionId: string; batchId: string }
  >();
  for (const group of scope.groups) {
    seen.set(`${group.classId}|${group.sectionId}|${group.batchId}`, {
      classId: group.classId,
      sectionId: group.sectionId,
      batchId: group.batchId,
    });
  }
  return [...seen.values()];
}

export function assertScopeCovers(
  scope: TeacherScope | null,
  target: {
    classId: string;
    sectionId?: string | null;
    batchId?: string | null;
  },
): void {
  if (scope === null) return;
  const covered = scope.groups.some(
    (group) =>
      group.classId === target.classId &&
      (target.sectionId == null || group.sectionId === target.sectionId) &&
      (target.batchId == null || group.batchId === target.batchId),
  );
  if (!covered) {
    throw forbiddenError("You are not assigned to this class/section/batch.");
  }
}

/** The teacher row for the signed-in user (self-scoped reports). */
export async function requireOwnTeacherId(
  tx: TenantTransaction,
  ctx: TenantContext,
): Promise<string> {
  const teacher = await tx.teacher.findFirst({
    where: { userId: ctx.userId },
    select: { id: true },
  });
  if (teacher === null) {
    throw forbiddenError("No teacher profile is linked to this account.");
  }
  return teacher.id;
}

/* -------------------------------------------------------------------------- *
 * Misc formatting
 * -------------------------------------------------------------------------- */

export function groupLabel(
  className: string | undefined,
  sectionName: string | undefined,
): string {
  if (className === undefined) return sectionName ?? "";
  return sectionName === undefined ? className : `${className}-${sectionName}`;
}

export function notFound(message: string): AppError {
  return new AppError("RPT_NOT_FOUND", message, 404);
}
