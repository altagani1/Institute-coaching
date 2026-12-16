import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { todayInZone, type CivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import type {
  BootstrapResponse,
  PullResponse,
  RegisterDeviceResponse,
} from "@/lib/sync-protocol";
import {
  BootstrapRequestSchema,
  PullRequestSchema,
  toRowVersionString,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { withPlatformTransaction, withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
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
import { countOwnUnread, listOwnInboxPage } from "@/server/services/notifications/inbox";
import { listOwnPreferences } from "@/server/services/notifications/preferences";
import {
  provisionInstitute,
  SYSTEM_EXPENSE_CATEGORIES,
  type ProvisionInstituteResult,
} from "@/server/services/platform/provision-institute";
import {
  loadDefaulters,
  resolveDefaultersAging,
  resolveFeeCollectionDaily,
  resolveFeeCollectionMonthly,
  resolveFeeOutstanding,
} from "@/server/services/reports/fees";
import {
  loadMonthlyFinance,
  resolveExpenseByCategory,
  resolveExpenseRegister,
  resolveProfitLoss,
  resolveRevenueTrend,
} from "@/server/services/reports/finance";
import {
  loadInstituteMeta,
  monthKeyOf,
  previousMonthKey,
} from "@/server/services/reports/shared";
import {
  resolveAdmissions,
  resolveAdmissionsRegister,
  resolveStudentsRoster,
} from "@/server/services/reports/students";
import {
  resolveSalaryRegister,
  resolveTeachersDirectory,
} from "@/server/services/reports/teachers";
import {
  resolveAttendanceAbsentees,
  resolveAttendanceSummary,
  resolveAttendanceTeacherSummary,
  resolveTeacherAttendance,
} from "@/server/services/reports/attendance";
import { bootstrapTable } from "@/server/services/sync/bootstrap";
import { bucketTablesForRole } from "@/server/services/sync/buckets";
import { registerDevice } from "@/server/services/sync/device";
import { pullChanges } from "@/server/services/sync/pull";
import { trailingMonthKeys } from "@/features/dashboard/mirror-compute";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * FIRST-RUN GATE — a freshly provisioned institute must render everywhere.
 *
 * Production incident (Track 2): every local test and smoke ran against the
 * seeded DEMO institute, so the dashboard (and every other first-run screen)
 * had never executed its server reads over an institute with ZERO batches /
 * classes / students / invoices / finance periods / attendance. This suite
 * provisions a bare institute through the EXACT runtime path the platform UI
 * uses (`withPlatformTransaction` → `provisionInstitute`, RLS live under the
 * non-BYPASSRLS `app_runtime` role) and then executes:
 *
 *   1. every dashboard widget read (services/dashboard/read.ts),
 *   2. the /reports screens' loaders + every resolver a new admin can run
 *      without picking entities that don't exist yet,
 *   3. the notifications inbox reads (bell + inbox RSC),
 *   4. the sync first-run (register device → bootstrap every admin-bucket
 *      table → first delta pull) that feeds every Class-B offline screen
 *      (/students, /fees, /attendance lists render from this data).
 *
 * Nothing may throw, and every value must be the designed empty state
 * (zeros, [], `percentage: null` — 06 §9 / 07 §5.7), never a crash.
 */

const SUPER_ADMIN = "0197ff00-0000-7000-8000-0000000000e0";
const TZ = "Asia/Karachi";
const BUILD = "2026.07.27-itest";
const SCHEMA = 2;

let superPool: Pool;
let provisioned: ProvisionInstituteResult;
let instituteId: string;
let adminUserId: string;
let ctx: TenantContext;
let today: CivilDate;
let monthKey: string;
let prevMonthKey: string;

function deviceToken(deviceId?: string): DeviceTokenContext {
  return {
    userId: adminUserId,
    instituteId,
    role: "admin",
    ...(deviceId !== undefined ? { deviceId } : {}),
    scopeVersion: 1,
    permissionsVersion: "v1",
    sessionId: "sess-fresh",
    jti: "jti-fresh",
  };
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  process.env.MIN_CLIENT_SCHEMA = "2";

  superPool = createSuperPool();
  const now = new Date();

  // The platform operator (fixture only — the runtime provisioning below is
  // the code under test). super_admin rows carry NULL institute_id (ADR-2).
  await superPool.query(
    `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                        created_at, updated_at, version)
     VALUES ($1, NULL, 'super_admin'::user_role, 'root@fresh.itest', 'x', 'Root', $2, $2, 1)`,
    [SUPER_ADMIN, now],
  );

  // EXACTLY what createInstituteAction does — the platform UI's code path,
  // under the app_runtime connection with RLS live.
  provisioned = await withPlatformTransaction(
    { userId: SUPER_ADMIN, requestId: "fresh-itest" },
    (tx) =>
      provisionInstitute(
        tx,
        {
          name: "Fresh Institute",
          slug: "fresh-itest",
          timezone: TZ,
          adminEmail: "admin@fresh.itest",
          adminFullName: "Fresh Admin",
          adminPassword: "temp-password-1",
          adminMustChangePassword: true,
        },
        { userId: SUPER_ADMIN, role: "super_admin", requestId: "fresh-itest" },
      ),
  );
  instituteId = provisioned.instituteId;
  adminUserId = provisioned.adminUserId;
  ctx = {
    instituteId,
    userId: adminUserId,
    role: "admin",
    requestId: "fresh-itest",
  };
  today = todayInZone(TZ);
  monthKey = monthKeyOf(today);
  prevMonthKey = previousMonthKey(monthKey);
}, 120_000);

afterAll(async () => {
  await superPool.end();
});

describe("provisioning (runtime path, RLS live)", () => {
  it("creates the 02 §17.2 baseline rows", () => {
    expect(provisioned.expenseCategoryIds.size).toBe(
      SYSTEM_EXPENSE_CATEGORIES.length,
    );
    expect(provisioned.lastRowVersion > 0n).toBe(true);
  });

  it("wrote institute_settings with the timezone (dashboard context input)", async () => {
    expect(await readInstituteTimezone(instituteId)).toBe(TZ);
  });
});

describe("dashboard widget reads on a bare institute", () => {
  it("#1 student count is 0", async () => {
    expect(await readStudentCount(instituteId)).toEqual({ value: 0 });
  });

  it("#1t teacher own-scope count is 0 (no groups / unknown group)", async () => {
    expect(await readOwnStudentCount(instituteId, [])).toEqual({ value: 0 });
    expect(
      await readOwnStudentCount(instituteId, [
        { classId: newId(), sectionId: newId(), batchId: newId() },
      ]),
    ).toEqual({ value: 0 });
  });

  it("#2 teacher count is 0", async () => {
    expect(await readTeacherCount(instituteId)).toEqual({ value: 0 });
  });

  it("#3 monthly collection is 0 for current and previous month", async () => {
    expect(
      await readMonthlyCollectionPair(instituteId, monthKey, prevMonthKey, TZ),
    ).toEqual({ paisa: 0, previousPaisa: 0 });
  });

  it("#4 monthly expenses are 0", async () => {
    expect(
      await readMonthlyExpensesPair(instituteId, monthKey, prevMonthKey),
    ).toEqual({ paisa: 0, previousPaisa: 0 });
  });

  it("#5 pending fees are all-zero with 0 open invoices", async () => {
    expect(await readPendingFees(instituteId, monthKey, prevMonthKey)).toEqual({
      outstandingPaisa: 0,
      openInvoices: 0,
      currentMonthOutstandingPaisa: 0,
      previousMonthOutstandingPaisa: 0,
    });
  });

  it("#6 collection trend zero-fills the 6-month window (and [] months)", async () => {
    const months = trailingMonthKeys(today, 6);
    expect(await readCollectionTrend(instituteId, months, TZ)).toEqual(
      months.map((month) => ({ month, collectedPaisa: 0 })),
    );
    expect(await readCollectionTrend(instituteId, [], TZ)).toEqual([]);
  });

  it("#7 expense breakdown is empty", async () => {
    expect(await readExpenseBreakdown(instituteId, monthKey)).toEqual([]);
  });

  it("#8 attendance today: no sheets ⇒ zeros and NULL percentage (07 §5.7)", async () => {
    const empty = {
      sheetsMarked: 0,
      roster: 0,
      present: 0,
      absent: 0,
      late: 0,
      leave: 0,
      halfDay: 0,
      percentage: null,
    };
    expect(await readAttendanceToday(instituteId, today, null)).toEqual(empty);
    expect(await readAttendanceToday(instituteId, today, [])).toEqual(empty);
  });

  it("#9 held payments count is 0", async () => {
    expect(await readHeldCount(instituteId)).toEqual({ count: 0 });
  });

  it("#10 birthdays are empty", async () => {
    expect(await readBirthdays(instituteId, today)).toEqual([]);
  });

  it("#11 recent announcements are empty", async () => {
    expect(await readRecentAnnouncements(instituteId)).toEqual([]);
  });
});

describe("/reports screens on a bare institute", () => {
  it("letterhead meta resolves (name + provisioned timezone)", async () => {
    expect(await loadInstituteMeta(ctx)).toEqual({
      name: "Fresh Institute",
      timezone: TZ,
      today,
    });
  });

  it("defaulters screen loader returns no rows", async () => {
    expect(await loadDefaulters(ctx, {}, today)).toEqual([]);
  });

  it("profit & loss months are provisional zeros (no finance periods yet)", async () => {
    const months = trailingMonthKeys(today, 6);
    const finance = await loadMonthlyFinance(ctx, months);
    expect(finance.map((m) => m.month)).toEqual(months);
    for (const month of finance) {
      expect(month.billedPaisa).toBe(0n);
      expect(month.collectedPaisa).toBe(0n);
      expect(month.outstandingPaisa).toBe(0n);
      expect(month.expensePaisa).toBe(0n);
      expect(month.netPaisa).toBe(0n);
      expect(month.expenseByCategory).toEqual({});
      expect(month.provisional).toBe(true);
    }
  });

  it("every entity-free register resolver renders an empty table", async () => {
    // Everything a new admin can run from the catalog before ANY setup —
    // i.e. every report whose params are only dates/months (entity pickers
    // have no options yet). Row-per-entity resolvers must produce empty
    // tables, never throw.
    const reports = await Promise.all([
      resolveFeeCollectionDaily(ctx, { date: today }),
      resolveFeeCollectionMonthly(ctx, { month: monthKey }),
      resolveFeeOutstanding(ctx, {}),
      resolveDefaultersAging(ctx, {}, today),
      resolveExpenseByCategory(ctx, { fromMonth: prevMonthKey, toMonth: monthKey }),
      resolveExpenseRegister(ctx, { from: today, to: today }),
      resolveStudentsRoster(ctx, {}),
      resolveAdmissionsRegister(ctx, { from: today, to: today }),
      resolveAdmissions(ctx, { from: today, to: today }),
      resolveTeachersDirectory(ctx),
      resolveSalaryRegister(ctx, { month: monthKey }),
      resolveAttendanceSummary(ctx, { from: today, to: today }),
      resolveAttendanceAbsentees(ctx, { date: today }),
      resolveAttendanceTeacherSummary(ctx, { month: monthKey }),
      resolveTeacherAttendance(ctx, { month: monthKey }),
    ]);
    for (const report of reports) {
      for (const section of report.sections) {
        expect(section.rows).toEqual([]);
      }
    }
  });

  it("month-per-row reports render zero rows per month, all provisional", async () => {
    // revenue-trend / profit-loss keep one row PER MONTH by design — on a
    // bare institute every figure must be a zero, flagged provisional.
    const trend = await resolveRevenueTrend(ctx, { endMonth: monthKey });
    const trendRows = trend.sections[0]?.rows ?? [];
    expect(trendRows).toHaveLength(12);
    for (const row of trendRows) {
      expect(row.slice(1, 5)).toEqual([0n, 0n, 0n, 0n]);
      expect(row[5]).toBe("provisional");
    }

    const pnl = await resolveProfitLoss(ctx, {
      fromMonth: prevMonthKey,
      toMonth: monthKey,
    });
    const monthRows = pnl.sections[0]?.rows ?? [];
    expect(monthRows).toHaveLength(2);
    for (const row of monthRows) {
      expect(row.slice(1, 4)).toEqual([0n, 0n, 0n]);
      expect(row[4]).toBe("provisional");
    }
    // No vouchers ⇒ the category section is genuinely empty.
    expect(pnl.sections[1]?.rows).toEqual([]);
  });
});

describe("notifications inbox on a fresh admin", () => {
  it("bell + inbox + preferences are empty", async () => {
    const result = await withTenantTransaction(ctx, async (tx) => ({
      unread: await countOwnUnread(tx, adminUserId),
      page: await listOwnInboxPage(tx, adminUserId, {
        unreadOnly: false,
        limit: 20,
      }),
      prefs: await listOwnPreferences(tx, ctx),
    }));
    expect(result.unread).toBe(0);
    expect(result.page).toEqual({ items: [], nextCursor: null });
    expect(result.prefs).toEqual([]);
  });
});

describe("sync first-run (feeds every Class-B offline screen)", () => {
  let reg: RegisterDeviceResponse;

  it("registers the admin's first device", async () => {
    reg = await registerDevice(
      deviceToken(),
      { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
      "fresh-itest",
    );
    expect(reg.epoch).toBe(1);
  });

  it("bootstraps every admin-bucket table (empty or baseline rows only)", async () => {
    const responses: BootstrapResponse[] = [];
    for (const table of bucketTablesForRole("admin")) {
      responses.push(
        await bootstrapTable(
          deviceToken(reg.deviceId),
          BootstrapRequestSchema.parse({
            deviceId: reg.deviceId,
            schemaVersion: SCHEMA,
            clientBuild: BUILD,
            table,
            page: 0,
          }),
          "fresh-itest",
        ),
      );
    }
    for (const response of responses) {
      expect(response.hasMore).toBe(false);
      for (const row of response.rows) {
        expect(row["institute_id"]).toBe(instituteId);
      }
    }
    // Provisioning DID seed sync-visible baseline rows (expense categories,
    // settings, grading) — the bootstrap must carry them, nothing else.
    const byTable = new Map(responses.map((r) => [r.table, r.rows.length]));
    expect(byTable.get("expense_categories")).toBe(
      SYSTEM_EXPENSE_CATEGORIES.length,
    );
    expect(byTable.get("students")).toBe(0);
    expect(byTable.get("fee_invoices")).toBe(0);
    expect(byTable.get("attendance_sheets")).toBe(0);
  });

  it("first delta pull from cursor 0 succeeds and reaches the counter head", async () => {
    const response: PullResponse = await pullChanges(
      deviceToken(reg.deviceId),
      PullRequestSchema.parse({
        deviceId: reg.deviceId,
        schemaVersion: SCHEMA,
        clientBuild: BUILD,
        cursor: toRowVersionString(0n),
        scopeVersion: 1,
        epoch: 1,
      }),
      "fresh-itest",
    );
    expect(response.hasMore).toBe(false);
    expect(BigInt(response.cursor)).toBe(provisioned.lastRowVersion);
  });
});
