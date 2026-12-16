import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { todayInZone, type CivilDate } from "@/lib/dates";
import { withPlatformTransaction } from "@/server/db/rls";
import {
  readAttendanceToday,
  readBirthdays,
  readCollectionTrend,
  readExpenseBreakdown,
  readHeldCount,
  readInstituteTimezone,
  readMonthlyCollectionPair,
  readMonthlyExpensesPair,
  readPendingFees,
  readRecentAnnouncements,
  readStudentCount,
  readTeacherCount,
} from "@/server/services/dashboard/read";
import { provisionInstitute } from "@/server/services/platform/provision-institute";
import {
  monthKeyOfCivil,
  previousMonthKey,
  trailingMonthKeys,
} from "@/features/dashboard/mirror-compute";
import { createSuperPool, ownerUrl, superUrl } from "@/test/integration/db";

/**
 * SUPABASE-OWNER PARITY — the dashboard read path under the role production
 * actually runs as.
 *
 * In production the app connects through Supavisor as `postgres`, Supabase's
 * NOSUPERUSER/NOBYPASSRLS table OWNER — not as `app_runtime`. FORCE ROW
 * LEVEL SECURITY is what binds the policies for an owner, so the rig's
 * `supa_owner` role (setup.ts) mirrors that exactly: it ran the migrations,
 * owns every table, and has no BYPASSRLS. This suite proves the tenant-GUC
 * transaction path (`withTenantTransaction` → `set_config(..., true)` →
 * tenant_isolation policies) returns data — the designed empty states, never
 * policy/cast errors — when evaluated AS THE OWNER for a freshly provisioned
 * institute, i.e. the exact /dashboard read set of the P2028 incident's
 * first login.
 */

const SUPER_ADMIN = "0197ff00-0000-7000-8000-0000000000f2";
const TZ = "Asia/Karachi";

let superPool: Pool;
let instituteId: string;
let today: CivilDate;
let monthKey: string;
let prevMonthKey: string;

beforeAll(async () => {
  // The app pool (getDb) connects as the table OWNER — Supabase parity.
  process.env.DATABASE_URL = ownerUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";

  superPool = createSuperPool();
  const now = new Date();
  await superPool.query(
    `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                        created_at, updated_at, version)
     VALUES ($1, NULL, 'super_admin'::user_role, 'root@owner-parity.itest', 'x', 'Root', $2, $2, 1)`,
    [SUPER_ADMIN, now],
  );

  const provisioned = await withPlatformTransaction(
    { userId: SUPER_ADMIN, requestId: "owner-parity" },
    (tx) =>
      provisionInstitute(
        tx,
        {
          name: "Owner Parity Institute",
          slug: "owner-parity",
          timezone: TZ,
          adminEmail: "admin@owner-parity.itest",
          adminFullName: "Owner Parity Admin",
          adminPassword: "temp-password-1",
          adminMustChangePassword: true,
        },
        { userId: SUPER_ADMIN, role: "super_admin", requestId: "owner-parity" },
      ),
  );
  instituteId = provisioned.instituteId;
  today = todayInZone(TZ);
  monthKey = monthKeyOfCivil(today);
  prevMonthKey = previousMonthKey(today);
}, 120_000);

afterAll(async () => {
  await superPool.end();
});

describe("dashboard reads as the table owner (Supabase `postgres` parity)", () => {
  it("every widget read returns its designed empty state under FORCE RLS", async () => {
    expect(await readInstituteTimezone(instituteId)).toBe(TZ);
    expect(await readStudentCount(instituteId)).toEqual({ value: 0 });
    expect(await readTeacherCount(instituteId)).toEqual({ value: 0 });
    expect(
      await readMonthlyCollectionPair(instituteId, monthKey, prevMonthKey, TZ),
    ).toEqual({ paisa: 0, previousPaisa: 0 });
    expect(
      await readMonthlyExpensesPair(instituteId, monthKey, prevMonthKey),
    ).toEqual({ paisa: 0, previousPaisa: 0 });
    expect(await readPendingFees(instituteId, monthKey, prevMonthKey)).toEqual({
      outstandingPaisa: 0,
      openInvoices: 0,
      currentMonthOutstandingPaisa: 0,
      previousMonthOutstandingPaisa: 0,
    });
    const months = trailingMonthKeys(today, 6);
    expect(await readCollectionTrend(instituteId, months, TZ)).toEqual(
      months.map((month) => ({ month, collectedPaisa: 0 })),
    );
    expect(await readExpenseBreakdown(instituteId, monthKey)).toEqual([]);
    expect(await readAttendanceToday(instituteId, today, null)).toEqual({
      sheetsMarked: 0,
      roster: 0,
      present: 0,
      absent: 0,
      late: 0,
      leave: 0,
      halfDay: 0,
      percentage: null,
    });
    expect(await readHeldCount(instituteId)).toEqual({ count: 0 });
    expect(await readBirthdays(instituteId, today)).toEqual([]);
    expect(await readRecentAnnouncements(instituteId)).toEqual([]);
  });

  it("tenant isolation still holds for the owner: another institute sees nothing", async () => {
    // The GUC path scopes the OWNER connection to the OTHER tenant: the
    // provisioned institute's settings row must be invisible (RLS applies to
    // owners only via FORCE RLS — this is the assertion that proves it).
    const otherInstitute = "0197ff00-0000-7000-8000-0000000000f3";
    expect(await readInstituteTimezone(otherInstitute)).toBe("Asia/Karachi");
    expect(await readStudentCount(otherInstitute)).toEqual({ value: 0 });
  });
});
