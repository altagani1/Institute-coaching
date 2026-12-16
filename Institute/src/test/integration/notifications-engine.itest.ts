import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { addDaysCivil, todayInZone } from "@/lib/dates";
import { newId } from "@/lib/ids";
import { blindIndex, encryptPii } from "@/server/crypto/pii";
import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { drainOutbox } from "@/server/services/notifications/dispatcher";
import { emitEvent } from "@/server/services/notifications/outbox";
import { registerEventHandler } from "@/server/services/notifications/registry";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * NOTIFICATION ENGINE end-to-end against real Postgres + RLS (09 §3/§4/§6):
 *
 * - emit → dispatch → notifications rows (in_app 'sent' at insert — the row
 *   IS the delivery) + SMS through the LOG driver INLINE (QStash unset) with
 *   a delivery row, cost accounting and usage counters;
 * - push degrades gracefully (VAPID unset → skipped/not_configured);
 * - idempotency: duplicate emits collapse on the event dedupe key; a re-run
 *   fan-out (event forced back to 'pending') inserts NO new notifications;
 * - preference suppression: an opt-out row → skipped/opt_out, never silent;
 * - poison: an unregistered event type dead-letters on the FIRST attempt;
 * - quiet hours: SMS is RE-SCHEDULED to the window edge, then sent.
 */

const INSTITUTE = "0197f200-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197f200-0000-7000-8000-0000000000e1";
const RECEPTIONIST_USER = "0197f200-0000-7000-8000-0000000000e2";
const STUDENT = "0197f200-0000-7000-8000-0000000000f1";
const GUARDIAN = "0197f200-0000-7000-8000-0000000000a1";
const PHONE_ROW = "0197f200-0000-7000-8000-0000000000b1";
const GUARDIAN_PHONE = "+923001112233";

const FIX_HLC = "0000000000000-0000-FIX";
// Emission stamps occurred_at / next_attempt_at with the REAL clock (emitEvent
// `new Date()` + the DB default `now()`), so drain clocks must be anchored to
// it: 12:00 PKT TOMORROW is strictly after every emission in this file on any
// host timezone (claim is `next_attempt_at <= now`; Asia/Karachi is fixed
// UTC+5), and comfortably outside the default 21→8 quiet window.
const TODAY = todayInZone("Asia/Karachi");
const NOON = new Date(`${addDaysCivil(TODAY, 1)}T07:00:00.000Z`);

const ctx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_ntf_engine",
};

let superPool: Pool;

/** Test event contribution — exercises all three channels in one event. */
const TEST_EVENT = "test.engine.pinged";
registerEventHandler(TEST_EVENT, {
  payload: z.object({ name: z.string() }),
  channels: ["in_app", "sms", "push"],
  templateKey: "test.engine",
  category: "fees",
  resolveRecipients: () =>
    Promise.resolve([
      { userId: ADMIN_USER },
      { userId: RECEPTIONIST_USER, channels: ["in_app"] as const },
      {
        guardianId: GUARDIAN,
        guardianPhone: GUARDIAN_PHONE,
        channels: ["sms"] as const,
      },
    ]),
  buildContent: (payload) => ({
    title: "Engine ping",
    body: "Hello {{name}} (in-app)",
    smsText: "Hello {{name}} (sms)",
    params: { name: payload.name },
    data: { url: "/dashboard" },
  }),
});

async function emitTestEvent(dedupeKey: string, name = "Ali"): Promise<void> {
  await withTenantTransaction(ctx, (tx) =>
    emitEvent(tx, INSTITUTE, {
      eventType: TEST_EVENT,
      entityType: "test",
      entityId: newId(),
      payload: { name },
      dedupeKey,
    }),
  );
}

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  // The degrade-path preconditions: no QStash (inline SMS), no VAPID (skip).
  delete process.env.QSTASH_TOKEN;
  delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Engine Institute', 'ntf-engine-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone, created_at, updated_at,
                                     version, row_version, hlc)
     VALUES ($1, $2, 'Asia/Karachi', $3, $3, 1, 1, $4)`,
    [newId(), INSTITUTE, now, FIX_HLC],
  );
  for (const [id, role, email] of [
    [ADMIN_USER, "admin", "admin@ntf-engine.itest"],
    [RECEPTIONIST_USER, "receptionist", "reception@ntf-engine.itest"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $3, $5, $5, 1)`,
      [id, INSTITUTE, role, email, now],
    );
  }
  await superPool.query(
    `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                           updated_at, version, row_version, hlc)
     VALUES ($1, $2, 'Ali Raza', 'male', $3, $3, 1, 1, $4)`,
    [STUDENT, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO guardians (id, institute_id, student_id, full_name, relationship,
                            is_primary, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, 'Raza Sr.', 'father', true, $4, $4, 1, 2, $5)`,
    [GUARDIAN, INSTITUTE, STUDENT, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO student_phones (id, institute_id, student_id, guardian_id, phone_enc,
                                 phone_hash, phone_last4, is_primary, sms_enabled,
                                 created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, true, $8, $8, 1, 3, $9)`,
    [
      PHONE_ROW,
      INSTITUTE,
      STUDENT,
      GUARDIAN,
      encryptPii(GUARDIAN_PHONE),
      blindIndex(GUARDIAN_PHONE),
      GUARDIAN_PHONE.slice(-4),
      now,
      FIX_HLC,
    ],
  );
});

afterAll(async () => {
  await superPool.end();
});

describe("emit → dispatch → notifications + deliveries", () => {
  it("fans one event out to in_app (sent at insert), sms (LOG driver inline) and push (skipped)", async () => {
    await emitTestEvent("test.engine:one");
    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_drain_1",
    });

    expect(stats.claimed).toBe(1);
    expect(stats.processed).toBe(1);
    expect(stats.dead).toBe(0);
    expect(stats.notificationsCreated).toBe(4); // 2 in_app + 1 sms + 1 push
    expect(stats.smsBatches).toEqual({ enqueued: 0, inline: 1 });
    expect(stats.push.skipped).toBe(1); // VAPID unset → graceful degrade

    const { rows: events } = await superPool.query<{
      status: string;
      processed_at: Date | null;
    }>(
      `SELECT status, processed_at FROM outbox_events
        WHERE institute_id = $1 AND dedupe_key = 'test.engine:one'`,
      [INSTITUTE],
    );
    expect(events[0]?.status).toBe("processed");
    expect(events[0]?.processed_at).not.toBeNull();

    const { rows } = await superPool.query<{
      channel: string;
      status: string;
      skipped_reason: string | null;
      recipient_user_id: string | null;
      phone_e164: string | null;
      body: string;
      sms_segments: number | null;
    }>(
      `SELECT channel, status, skipped_reason, recipient_user_id, phone_e164, body, sms_segments
         FROM notifications WHERE institute_id = $1 ORDER BY channel, recipient_user_id`,
      [INSTITUTE],
    );
    expect(rows).toHaveLength(4);

    const inApp = rows.filter((r) => r.channel === "in_app");
    expect(inApp).toHaveLength(2);
    for (const row of inApp) {
      expect(row.status).toBe("sent"); // the row IS the delivery (09 §4.1)
      expect(row.body).toBe("Hello Ali (in-app)");
    }

    const sms = rows.find((r) => r.channel === "sms");
    expect(sms).toMatchObject({
      status: "sent",
      phone_e164: GUARDIAN_PHONE,
      body: "Hello Ali (sms)",
      sms_segments: 1,
    });

    const push = rows.find((r) => r.channel === "push");
    expect(push).toMatchObject({
      status: "skipped",
      skipped_reason: "not_configured",
    });

    // Exactly ONE physical delivery row: the LOG-driver SMS attempt.
    const { rows: deliveries } = await superPool.query<{
      provider: string;
      status: string;
      attempt_no: number;
      segments: number | null;
    }>(
      `SELECT d.provider, d.status, d.attempt_no, d.segments
         FROM notification_deliveries d WHERE d.institute_id = $1`,
      [INSTITUTE],
    );
    expect(deliveries).toEqual([
      { provider: "log", status: "sent", attempt_no: 1, segments: 1 },
    ]);

    // Usage counter updated in the SAME tx as the delivery row (09 §8).
    const { rows: usage } = await superPool.query<{ segments_sent: number }>(
      `SELECT segments_sent FROM sms_usage_counters WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(usage[0]?.segments_sent).toBe(1);
  });

  it("dedupe is honored end to end: duplicate emit + forced re-fan-out insert nothing", async () => {
    // Duplicate emit with the SAME dedupe key: skipDuplicates → one event.
    await emitTestEvent("test.engine:one");
    const { rows: eventCount } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events
        WHERE institute_id = $1 AND dedupe_key = 'test.engine:one'`,
      [INSTITUTE],
    );
    expect(eventCount[0]?.n).toBe("1");

    // Crash-replay simulation: force the processed event back to pending.
    await superPool.query(
      `UPDATE outbox_events SET status = 'pending', next_attempt_at = now()
        WHERE institute_id = $1 AND dedupe_key = 'test.engine:one'`,
      [INSTITUTE],
    );
    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_drain_2",
    });
    expect(stats.claimed).toBe(1);
    expect(stats.processed).toBe(1);
    expect(stats.notificationsCreated).toBe(0); // uq dedupe: nothing new

    const { rows } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM notifications WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(rows[0]?.n).toBe("4");
  });

  it("preference opt-out produces a first-class skipped row, never a silent drop", async () => {
    await superPool.query(
      `INSERT INTO notification_preferences (id, institute_id, recipient_kind, recipient_id,
                                             channel, category, opted_out, created_at, updated_at, version)
       VALUES ($1, $2, 'user', $3, 'in_app', 'all', true, $4, $4, 1)`,
      [newId(), INSTITUTE, RECEPTIONIST_USER, new Date()],
    );
    await emitTestEvent("test.engine:two", "Sara");
    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_drain_3",
    });
    expect(stats.processed).toBe(1);
    expect(stats.notificationsCreated).toBe(4);
    expect(stats.notificationsSkipped).toBeGreaterThanOrEqual(1);

    const { rows } = await superPool.query<{
      recipient_user_id: string | null;
      status: string;
      skipped_reason: string | null;
    }>(
      `SELECT recipient_user_id, status, skipped_reason FROM notifications n
        WHERE n.institute_id = $1 AND n.channel = 'in_app'
          AND n.dedupe_key LIKE '%test.engine:two%'`,
      [INSTITUTE],
    );
    expect(rows).toHaveLength(2);
    const receptionist = rows.find(
      (r) => r.recipient_user_id === RECEPTIONIST_USER,
    );
    expect(receptionist).toMatchObject({
      status: "skipped",
      skipped_reason: "opt_out",
    });
    const admin = rows.find((r) => r.recipient_user_id === ADMIN_USER);
    expect(admin?.status).toBe("sent");
  });

  it("an unregistered event type is poison: dead on the FIRST attempt", async () => {
    await withTenantTransaction(ctx, (tx) =>
      emitEvent(tx, INSTITUTE, {
        eventType: "test.engine.unregistered",
        entityType: "test",
        entityId: newId(),
        payload: {},
        dedupeKey: "test.engine:poison",
      }),
    );
    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_drain_4",
    });
    expect(stats.dead).toBe(1);
    expect(stats.retried).toBe(0);

    const { rows } = await superPool.query<{
      status: string;
      attempts: number;
      last_error: string | null;
    }>(
      `SELECT status, attempts, last_error FROM outbox_events
        WHERE institute_id = $1 AND dedupe_key = 'test.engine:poison'`,
      [INSTITUTE],
    );
    expect(rows[0]).toMatchObject({ status: "dead", attempts: 1 });
    expect(rows[0]?.last_error).toContain("No event handler registered");
  });

  it("quiet hours re-schedule SMS to the window edge, then send (never skip)", async () => {
    await emitTestEvent("test.engine:three", "Adeel");
    // 23:00 PKT on NOON's local day — inside the default 21→8 quiet window.
    const night = new Date(`${addDaysCivil(TODAY, 1)}T18:00:00.000Z`);
    const nightStats = await drainOutbox({
      now: night,
      instituteId: INSTITUTE,
      requestId: "req_drain_5",
    });
    expect(nightStats.processed).toBe(1);

    const { rows: parked } = await superPool.query<{
      status: string;
      scheduled_for: Date | null;
    }>(
      `SELECT status, scheduled_for FROM notifications
        WHERE institute_id = $1 AND channel = 'sms'
          AND dedupe_key LIKE '%test.engine:three%'`,
      [INSTITUTE],
    );
    expect(parked[0]?.status).toBe("queued");
    // Re-scheduled to 08:00 PKT next morning = 03:00 UTC.
    expect(parked[0]?.scheduled_for?.toISOString()).toBe(
      `${addDaysCivil(TODAY, 2)}T03:00:00.000Z`,
    );

    // 09:00 PKT next morning: the sweep picks it up and the LOG driver sends.
    const morning = new Date(`${addDaysCivil(TODAY, 2)}T04:00:00.000Z`);
    await drainOutbox({
      now: morning,
      instituteId: INSTITUTE,
      requestId: "req_drain_6",
    });
    const { rows: sent } = await superPool.query<{ status: string }>(
      `SELECT status FROM notifications
        WHERE institute_id = $1 AND channel = 'sms'
          AND dedupe_key LIKE '%test.engine:three%'`,
      [INSTITUTE],
    );
    expect(sent[0]?.status).toBe("sent");
  });
});
