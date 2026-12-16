import { Prisma } from "@prisma/client";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { todayInZone, type CivilDate } from "@/lib/dates";
import {
  BootstrapRequestSchema,
  PullRequestSchema,
  toRowVersionString,
} from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import { withPlatformTransaction, withTenantTransaction } from "@/server/db/rls";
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
import {
  countOwnUnread,
  listOwnInboxPage,
} from "@/server/services/notifications/inbox";
import {
  provisionInstitute,
  type ProvisionInstituteResult,
} from "@/server/services/platform/provision-institute";
import { bootstrapTable } from "@/server/services/sync/bootstrap";
import { bucketTablesForRole } from "@/server/services/sync/buckets";
import { registerDevice } from "@/server/services/sync/device";
import { pullChanges } from "@/server/services/sync/pull";
import {
  monthKeyOfCivil,
  previousMonthKey,
  trailingMonthKeys,
} from "@/features/dashboard/mirror-compute";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";
import {
  startLatencyProxy,
  type LatencyProxy,
} from "@/test/integration/latency-proxy";

/**
 * FIRST-LOGIN BURST GATE — the production P2028 incident, reproduced shape.
 *
 * Incident: a freshly provisioned institute's admin logs in for the first
 * time; /dashboard cache-misses every `'use cache'` widget simultaneously
 * (each widget = one interactive tenant transaction) WHILE the offline-sync
 * engine, on the same serverless instance, runs its first-run sequence:
 * register-device → bootstrap-page every admin-bucket table → first delta
 * pull. Over Supavisor every statement pays a real round trip, and with the
 * old `max: 2` serverless pg pool the transaction queue tail exceeded
 * `maxWait` (5 s) → `P2028: Unable to start a transaction in the given
 * time`. A failed wave caches NOTHING, so the user's inevitable refreshes
 * repeat the full cold fan-out — and every timed-out waiter still burns pool
 * time when its discarded BEGIN finally acquires (Prisma rolls it back), so
 * the queue never drained: the "repeated P2028" signature in the logs.
 *
 * This suite drives that burst — sync first-run + overlapping cold render
 * waves (login render, refresh, another refresh), each with the layout
 * bell's inbox read — through a latency-injecting TCP proxy
 * (`latency-proxy.ts`) against a pool configured EXACTLY like production
 * (`process.env.VERCEL` → serverless pool size, DEFAULT_TX maxWait 5 s):
 *
 *   1. measured transaction budgets — the cold dashboard read set stays ONE
 *      transaction per widget (pair reads batched), so a regression that
 *      splits widgets back into multiple transactions fails here;
 *   2. ZERO P2028 across the whole burst;
 *   3. bounded wall time.
 *
 * (Post-fix the test still runs every wave fully cold — in production later
 * waves would hit `'use cache'` fills; the over-approximation is the
 * conservative direction.)
 */

const SUPER_ADMIN = "0197ff00-0000-7000-8000-0000000000f1";
const TZ = "Asia/Karachi";
const BUILD = "2026.07.27-itest";
const SCHEMA = 2;

/**
 * Injected latency per app→DB round trip during the burst. In-region Vercel
 * `sin1` ↔ Supabase `ap-southeast-1` measures ~20–60 ms per pooled round
 * trip under load; 40 ms is the upper-middle of that band. (The pre-fix
 * `max: 2` pool fails this suite from ~40 ms; see the reproduction notes in
 * the PR.)
 */
const BURST_LATENCY_MS = Number(process.env.BURST_LATENCY_MS ?? 40);
/** Cold render waves: login render + the refreshes a failing/slow first
 * paint provokes. Nothing is cached between waves pre-fix (fills failed). */
const RENDER_WAVES = 3;
const WAVE_SPACING_MS = 800;
/**
 * Wall-time ceiling. The sync first-run is inherently sequential
 * (~300 round trips ≈ 12 s at 40 ms — latency-bound by construction, it
 * overlaps the render waves without blocking them); the bound catches
 * queue-collapse regressions (the pre-fix pool pushed the dashboard tail
 * past maxWait = 5 s long before any of this mattered).
 */
const WALL_BUDGET_MS = 17_000;

let proxy: LatencyProxy;
let superPool: Pool;
let provisioned: ProvisionInstituteResult;
let instituteId: string;
let adminUserId: string;
let today: CivilDate;
let monthKey: string;
let prevMonthKey: string;
let trendMonths: string[];

function deviceToken(deviceId?: string): DeviceTokenContext {
  return {
    userId: adminUserId,
    instituteId,
    role: "admin",
    ...(deviceId !== undefined ? { deviceId } : {}),
    scopeVersion: 1,
    permissionsVersion: "v1",
    sessionId: "sess-burst",
    jti: "jti-burst",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One cold /dashboard render, exactly as the RSC tree issues it
 * (dashboard-screen.tsx + queries.ts, admin grid): the dynamic context hole
 * resolves the timezone FIRST, then every widget loader fans out
 * concurrently — one `'use cache'` scope (= one tenant transaction) each —
 * while the layout's NotificationBell fetches its inbox snapshot.
 */
async function coldDashboardRender(): Promise<PromiseSettledResult<unknown>[]> {
  const [timezoneResult] = await Promise.allSettled([
    readInstituteTimezone(instituteId),
  ]);
  const timezone =
    timezoneResult.status === "fulfilled" ? timezoneResult.value : TZ;
  const widgets = await Promise.allSettled([
    readStudentCount(instituteId), // #1 students
    readTeacherCount(instituteId), // #2 teachers
    readMonthlyCollectionPair(instituteId, monthKey, prevMonthKey, timezone), // #3
    readMonthlyExpensesPair(instituteId, monthKey, prevMonthKey), // #4
    readPendingFees(instituteId, monthKey, prevMonthKey), // #5
    readCollectionTrend(instituteId, trendMonths, timezone), // #6
    readExpenseBreakdown(instituteId, monthKey), // #7
    readAttendanceToday(instituteId, today, null), // #8
    readHeldCount(instituteId), // #9
    readBirthdays(instituteId, today), // #10
    readRecentAnnouncements(instituteId), // #11
    // Layout bell (notifications/queries.ts getInboxPage — one transaction).
    withTenantTransaction(
      {
        instituteId,
        userId: adminUserId,
        role: "admin",
        requestId: "burst-bell",
      },
      async (tx) => ({
        unread: await countOwnUnread(tx, adminUserId),
        page: await listOwnInboxPage(tx, adminUserId, {
          unreadOnly: false,
          limit: 20,
        }),
      }),
    ),
  ]);
  return [timezoneResult, ...widgets];
}

/** Transactions per cold render: timezone + 11 widgets + bell. */
const RENDER_TX_BUDGET = 13;

/**
 * The offline-sync engine's first run (sync-client.ts): register-device,
 * then SEQUENTIAL bootstrap paging over every admin-bucket table, then the
 * first delta pull — one long chain of interactive transactions.
 */
async function syncFirstRun(): Promise<void> {
  const reg = await registerDevice(
    deviceToken(),
    { platform: "itest", clientBuild: BUILD, schemaVersion: SCHEMA },
    "burst-itest",
  );
  for (const table of bucketTablesForRole("admin")) {
    for (let page = 0; ; page += 1) {
      const response = await bootstrapTable(
        deviceToken(reg.deviceId),
        BootstrapRequestSchema.parse({
          deviceId: reg.deviceId,
          schemaVersion: SCHEMA,
          clientBuild: BUILD,
          table,
          page,
        }),
        "burst-itest",
      );
      if (!response.hasMore) break;
    }
  }
  await pullChanges(
    deviceToken(reg.deviceId),
    PullRequestSchema.parse({
      deviceId: reg.deviceId,
      schemaVersion: SCHEMA,
      clientBuild: BUILD,
      cursor: toRowVersionString(0n),
      scopeVersion: 1,
      epoch: 1,
    }),
    "burst-itest",
  );
}

/** register(1) + one tx per bootstrapped table + pull(1) + device-touch(1)
 *  + kill-switch control block(1). */
function syncTxBudget(): number {
  return bucketTablesForRole("admin").length + 4;
}

function isP2028(reason: unknown): boolean {
  return (
    reason instanceof Prisma.PrismaClientKnownRequestError &&
    reason.code === "P2028"
  );
}

function rejections(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r): unknown => r.reason);
}

beforeAll(async () => {
  // Proxy the app's every connection through the latency injector; latency
  // stays 0 for fixture arrangement and is raised only for the burst.
  const target = new URL(runtimeUrl());
  proxy = await startLatencyProxy({
    targetHost: target.hostname,
    targetPort: Number(target.port),
    latencyMs: 0,
  });
  const proxied = new URL(runtimeUrl());
  proxied.hostname = "127.0.0.1";
  proxied.port = String(proxy.port);

  // Production pool shape: `VERCEL` makes client.ts pick the serverless pool
  // size; PG_POOL_MAX must NOT override it here. (BURST_POOL_MAX is an
  // ops-investigation knob — e.g. BURST_POOL_MAX=2 replays the incident's
  // pre-fix pool and MUST fail this suite.)
  if (process.env.BURST_POOL_MAX !== undefined) {
    process.env.PG_POOL_MAX = process.env.BURST_POOL_MAX;
  } else {
    delete process.env.PG_POOL_MAX;
  }
  process.env.VERCEL = "1";
  process.env.DATABASE_URL = proxied.toString();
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
     VALUES ($1, NULL, 'super_admin'::user_role, 'root@burst.itest', 'x', 'Root', $2, $2, 1)`,
    [SUPER_ADMIN, now],
  );

  provisioned = await withPlatformTransaction(
    { userId: SUPER_ADMIN, requestId: "burst-itest" },
    (tx) =>
      provisionInstitute(
        tx,
        {
          name: "Burst Institute",
          slug: "burst-itest",
          timezone: TZ,
          adminEmail: "admin@burst.itest",
          adminFullName: "Burst Admin",
          adminPassword: "temp-password-1",
          adminMustChangePassword: true,
        },
        { userId: SUPER_ADMIN, role: "super_admin", requestId: "burst-itest" },
      ),
  );
  instituteId = provisioned.instituteId;
  adminUserId = provisioned.adminUserId;
  today = todayInZone(TZ);
  monthKey = monthKeyOfCivil(today);
  prevMonthKey = previousMonthKey(today);
  trendMonths = trailingMonthKeys(today, 6);
}, 120_000);

afterAll(async () => {
  await superPool.end();
  await proxy.close();
});

describe("first-login burst (prod pool shape, Supabase-like RTT)", () => {
  it("cold dashboard render stays within one transaction per widget", async () => {
    proxy.resetStats();
    const results = await coldDashboardRender();
    const stats = proxy.stats();
    console.info(
      `[burst] dashboard cold render: ${stats.begins} tx, ` +
        `${stats.simpleQueries + stats.parses} statements, ` +
        `~${stats.simpleQueries + stats.syncs} round trips`,
    );
    expect(rejections(results)).toEqual([]);
    expect(stats.begins).toBe(RENDER_TX_BUDGET);
    expect(stats.commits).toBe(RENDER_TX_BUDGET);
  });

  it("sync first-run transaction count matches its request count", async () => {
    proxy.resetStats();
    await syncFirstRun();
    const stats = proxy.stats();
    console.info(
      `[burst] sync first-run (${bucketTablesForRole("admin").length} tables): ` +
        `${stats.begins} tx, ${stats.simpleQueries + stats.parses} statements, ` +
        `~${stats.simpleQueries + stats.syncs} round trips`,
    );
    expect(stats.begins).toBe(syncTxBudget());
  });

  it(
    "sync first-run + overlapping cold render waves: zero P2028, bounded wall time",
    { timeout: 90_000 },
    async () => {
      proxy.setLatency(BURST_LATENCY_MS);
      proxy.resetStats();
      const startedAt = Date.now();
      const [sync, ...waves] = await Promise.all([
        Promise.allSettled([syncFirstRun()]),
        ...Array.from({ length: RENDER_WAVES }, (_, wave) =>
          sleep(wave * WAVE_SPACING_MS).then(coldDashboardRender),
        ),
      ]);
      const wallMs = Date.now() - startedAt;
      proxy.setLatency(0);

      const failures = [...rejections(sync), ...waves.flatMap(rejections)];
      const p2028 = failures.filter(isP2028);
      const stats = proxy.stats();
      console.info(
        `[burst] ${RENDER_WAVES} waves + sync @${BURST_LATENCY_MS}ms RTT: ` +
          `${wallMs}ms wall, ${stats.begins} tx, ` +
          `${stats.simpleQueries + stats.parses} statements, ` +
          `${p2028.length} P2028, ${failures.length} failures`,
      );

      expect(p2028).toEqual([]);
      expect(failures).toEqual([]);
      // No extra transactions smuggled in by retries or widget splits.
      expect(stats.begins).toBe(RENDER_WAVES * RENDER_TX_BUDGET + syncTxBudget());
      expect(wallMs).toBeLessThan(WALL_BUDGET_MS);
    },
  );
});
