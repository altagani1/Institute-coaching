import "server-only";

import { cacheLife, cacheTag } from "next/cache";

import { cacheTagFor } from "@/lib/cache-tags";
import { todayInZone, type CivilDate } from "@/lib/dates";
import type { Role } from "@/lib/permissions";
import { buildTenantContext, ensurePermission } from "@/server/dal/context";
import { resolveTeacherScope } from "@/server/dal/teacher-scope";
import {
  readAttendanceToday,
  readBirthdays,
  readCollectionTrend,
  readExpenseBreakdown,
  readHeldCount,
  readInstituteTimezone,
  readMonthlyCollectionPair,
  readMonthlyExpensesPair,
  readOwnStudentCount,
  readPendingFees,
  readRecentAnnouncements,
  readStudentCount,
  readTeacherCount,
} from "@/server/services/dashboard/read";
import {
  monthKeyOfCivil,
  previousMonthKey,
  trailingMonthKeys,
} from "@/features/dashboard/mirror-compute";
import type {
  AnnouncementItem,
  AttendanceTodaySummary,
  BirthdayItem,
  CollectionPoint,
  CountStat,
  ExpenseSlice,
  HeldPaymentsStat,
  MoneyStat,
  MonthKey,
  PendingFeesStat,
  TeacherGroupRef,
} from "@/features/dashboard/types";

/**
 * Dashboard widget queries (07 §6.2/§6.3) — the codebase's first REAL
 * `'use cache'` consumers, so the pattern here is the reference:
 *
 * - {@link getDashboardContext} is the ONLY dynamic read: it resolves the
 *   session (headers/cookies) and the institute timezone, then derives every
 *   serializable argument (instituteId, civil date, month keys, teacher
 *   groups). Nothing below it ever touches a runtime API.
 * - Each `get*` wrapper is `'use cache'` + a `cacheLife` profile + `cacheTag`s
 *   per the 07 §6.3 widget table; the RAW reads live in
 *   `src/server/services/dashboard/read.ts` (plain Prisma over the tenant
 *   client, exercised directly by the integration rig). Cache keys are the
 *   wrappers' arguments.
 * - Every widget is double-tagged: the fine-grained 07 §6.3 tag (grammar
 *   03 §4.1) AND the coarse tag the existing writers actually invalidate
 *   (`fees:{iid}:summary`, `expenses:{iid}`, `attendance:{iid}`, …), so
 *   Server-Action `updateTag`s, job `revalidateTag`s and the sync-push
 *   invalidation (services/sync/invalidation.ts) all reach these entries.
 */

/* -------------------------------------------------------------------------- *
 * Context — resolved OUTSIDE every cached scope
 * -------------------------------------------------------------------------- */

export type { TeacherGroupRef } from "@/features/dashboard/types";

export interface DashboardContext {
  instituteId: string;
  role: Role;
  timezone: string;
  /** Civil today in the institute timezone. */
  today: CivilDate;
  /** `'YYYY-MM'` of today / the previous month. */
  monthKey: MonthKey;
  prevMonthKey: MonthKey;
  /** Ascending 6-month window ending at the current month (trend chart). */
  trendMonths: MonthKey[];
  /** Distinct assigned (class, section, batch) triples — teacher role only. */
  teacherGroups: TeacherGroupRef[] | null;
}

/**
 * Session → dashboard context. Dynamic (reads headers via the DAL); callers
 * keep it inside the page's `<Suspense>` hole so the static shell streams
 * first. Throws the DAL's typed errors for the screen to translate.
 */
export async function getDashboardContext(): Promise<DashboardContext> {
  const ctx = await buildTenantContext();
  ensurePermission(ctx, "dashboard:read");

  const timezone = await getInstituteTimezone(ctx.instituteId);
  const today = todayInZone(timezone);

  let teacherGroups: TeacherGroupRef[] | null = null;
  if (ctx.role === "teacher") {
    const scope = await resolveTeacherScope(ctx);
    const seen = new Map<string, TeacherGroupRef>();
    for (const group of scope.groups) {
      seen.set(`${group.classId}|${group.sectionId}|${group.batchId}`, {
        classId: group.classId,
        sectionId: group.sectionId,
        batchId: group.batchId,
      });
    }
    teacherGroups = [...seen.values()];
  }

  return {
    instituteId: ctx.instituteId,
    role: ctx.role,
    timezone,
    today,
    monthKey: monthKeyOfCivil(today),
    prevMonthKey: previousMonthKey(today),
    trendMonths: trailingMonthKeys(today, 6),
    teacherGroups,
  };
}

/** Timezone rarely changes: cached per institute under the settings tag. */
export async function getInstituteTimezone(
  instituteId: string,
): Promise<string> {
  "use cache";
  cacheLife("days");
  cacheTag(cacheTagFor("settings", instituteId));
  return readInstituteTimezone(instituteId);
}

/* -------------------------------------------------------------------------- *
 * Cached widget wrappers (cacheLife profile + tags per 07 §6.3)
 * -------------------------------------------------------------------------- */

/** #1 Total students — `'hours'`; invalidated on admit/withdraw/promote. */
export async function getStudentCount(instituteId: string): Promise<CountStat> {
  "use cache";
  cacheLife("hours");
  cacheTag(cacheTagFor("students", instituteId));
  return readStudentCount(instituteId);
}

/** #1t Teacher own-scope variant (cache key includes the groups arg). */
export async function getOwnStudentCount(
  instituteId: string,
  groups: TeacherGroupRef[],
): Promise<CountStat> {
  "use cache";
  cacheLife("hours");
  cacheTag(cacheTagFor("students", instituteId));
  return readOwnStudentCount(instituteId, groups);
}

/** #2 Active teachers — `'hours'`; teacher CRUD invalidates. */
export async function getTeacherCount(instituteId: string): Promise<CountStat> {
  "use cache";
  cacheLife("hours");
  cacheTag(cacheTagFor("teachers", instituteId));
  return readTeacherCount(instituteId);
}

/** #3 Monthly collection — `'minutes'`; payment record/void/held-confirm.
 * Both months resolve in ONE tenant transaction (11 §3 stampede budget). */
export async function getMonthlyCollection(
  instituteId: string,
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
  timezone: string,
): Promise<MoneyStat> {
  "use cache";
  cacheLife("minutes");
  cacheTag(
    cacheTagFor("fees", instituteId, "summary"),
    cacheTagFor("fees", instituteId, `collections:${monthKey}`),
  );
  return readMonthlyCollectionPair(instituteId, monthKey, prevMonthKey, timezone);
}

/** #4 Monthly expenses — `'minutes'`; voucher create/approve/void.
 * Both months resolve in ONE tenant transaction (11 §3 stampede budget). */
export async function getMonthlyExpenses(
  instituteId: string,
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
): Promise<MoneyStat> {
  "use cache";
  cacheLife("minutes");
  cacheTag(
    cacheTagFor("expenses", instituteId),
    cacheTagFor("expenses", instituteId, monthKey),
  );
  return readMonthlyExpensesPair(instituteId, monthKey, prevMonthKey);
}

/** #5 Pending fees — `'minutes'`; payment/invoice/discount events. */
export async function getPendingFees(
  instituteId: string,
  monthKey: MonthKey,
  prevMonthKey: MonthKey,
): Promise<PendingFeesStat> {
  "use cache";
  cacheLife("minutes");
  cacheTag(
    cacheTagFor("fees", instituteId, "summary"),
    cacheTagFor("fees", instituteId, "outstanding"),
    cacheTagFor("fees", instituteId, "defaulters"),
  );
  return readPendingFees(instituteId, monthKey, prevMonthKey);
}

/** #6 Collection trend — `'hours'`; same writers as #3. */
export async function getCollectionTrend(
  instituteId: string,
  months: MonthKey[],
  timezone: string,
): Promise<CollectionPoint[]> {
  "use cache";
  cacheLife("hours");
  cacheTag(
    cacheTagFor("fees", instituteId, "summary"),
    cacheTagFor("fees", instituteId, "trend"),
  );
  return readCollectionTrend(instituteId, months, timezone);
}

/** #7 Expense breakdown — `'hours'`. */
export async function getExpenseBreakdown(
  instituteId: string,
  monthKey: MonthKey,
): Promise<ExpenseSlice[]> {
  "use cache";
  cacheLife("hours");
  cacheTag(
    cacheTagFor("expenses", instituteId),
    cacheTagFor("expenses", instituteId, "trend"),
  );
  return readExpenseBreakdown(instituteId, monthKey);
}

/** #8 Today's attendance — `'minutes'`; `attendance.sheet.marked`. */
export async function getAttendanceToday(
  instituteId: string,
  date: CivilDate,
  groups: TeacherGroupRef[] | null,
): Promise<AttendanceTodaySummary> {
  "use cache";
  cacheLife("minutes");
  cacheTag(
    cacheTagFor("attendance", instituteId),
    cacheTagFor("attendance", instituteId, date),
  );
  return readAttendanceToday(instituteId, date, groups);
}

/** #9 Held payments — `'minutes'`; held resolution updates fees summary. */
export async function getHeldCount(
  instituteId: string,
): Promise<HeldPaymentsStat> {
  "use cache";
  cacheLife("minutes");
  cacheTag(cacheTagFor("fees", instituteId, "summary"));
  return readHeldCount(instituteId);
}

/** #10 Birthdays — `'days'`, keyed by the civil-date argument (rolls at
 * institute midnight because `today` is part of the cache key). */
export async function getBirthdays(
  instituteId: string,
  today: CivilDate,
): Promise<BirthdayItem[]> {
  "use cache";
  cacheLife("days");
  cacheTag(
    cacheTagFor("students", instituteId),
    cacheTagFor("students", instituteId, `birthdays:${today}`),
  );
  return readBirthdays(instituteId, today);
}

/** #11 Recent announcements — `'minutes'`; publish/expire. */
export async function getRecentAnnouncements(
  instituteId: string,
): Promise<AnnouncementItem[]> {
  "use cache";
  cacheLife("minutes");
  cacheTag(cacheTagFor("announcements", instituteId));
  return readRecentAnnouncements(instituteId);
}
