import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { withTenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import {
  countOwnUnread,
  listOwnInboxPage,
  markAllOwnRead,
  markOwnRead,
} from "@/server/services/notifications/inbox";
import {
  listOwnPreferences,
  setOwnPreference,
} from "@/server/services/notifications/preferences";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * INBOX read/mark-read + preference round-trip against real Postgres + RLS
 * (09 §4.1) — the DAL cores behind `GET /api/v1/notifications` and the
 * `markRead`/`markAllRead`/`setNotificationPreference` Server Actions:
 *
 * - unread counts and keyset pagination are OWN-ROW scoped;
 * - `markOwnRead` silently ignores another user's ids (ownership is the
 *   shape of the where-clause, not a check around it);
 * - `markAllOwnRead` clears only the caller's rows;
 * - the self-service preference upsert round-trips create → read → update.
 */

const INSTITUTE = "0197f900-0000-7000-8000-00000000000b";
const ADMIN_USER = "0197f900-0000-7000-8000-0000000000e1";
const RECEPTIONIST_USER = "0197f900-0000-7000-8000-0000000000e2";

const adminCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_ntf_inbox_admin",
};
const receptionistCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: RECEPTIONIST_USER,
  role: "receptionist",
  requestId: "req_ntf_inbox_rec",
};

let superPool: Pool;

/** Seeded in-app rows, newest → oldest for the admin; one for the other user. */
const ADMIN_ROWS = [
  { id: "0197f900-0000-7000-8000-0000000000a3", minutesAgo: 5 },
  { id: "0197f900-0000-7000-8000-0000000000a2", minutesAgo: 60 },
  { id: "0197f900-0000-7000-8000-0000000000a1", minutesAgo: 60 * 26 },
] as const;
const OTHER_ROW = "0197f900-0000-7000-8000-0000000000b1";

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Inbox Institute', 'ntf-inbox-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  for (const [id, role, email] of [
    [ADMIN_USER, "admin", "admin@ntf-inbox.itest"],
    [RECEPTIONIST_USER, "receptionist", "reception@ntf-inbox.itest"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $3, $5, $5, 1)`,
      [id, INSTITUTE, role, email, now],
    );
  }

  const insertNotification = async (
    id: string,
    userId: string,
    createdAt: Date,
  ): Promise<void> => {
    await superPool.query(
      `INSERT INTO notifications (id, institute_id, channel, template_key, locale,
                                  recipient_kind, recipient_id, recipient_user_id,
                                  title, body, data, dedupe_key, status,
                                  created_at, updated_at, version)
       VALUES ($1, $2, 'in_app', 'fees.dues_generated_digest', 'en',
               'user', $3, $3,
               'Dues generated', 'Monthly dues were generated.',
               '{"url":"/fees"}'::jsonb, $4, 'sent', $5, $5, 1)`,
      [id, INSTITUTE, userId, `itest:inbox:${id}`, createdAt],
    );
  };

  for (const row of ADMIN_ROWS) {
    await insertNotification(
      row.id,
      ADMIN_USER,
      new Date(now.getTime() - row.minutesAgo * 60_000),
    );
  }
  await insertNotification(
    OTHER_ROW,
    RECEPTIONIST_USER,
    new Date(now.getTime() - 30 * 60_000),
  );
});

afterAll(async () => {
  await superPool.end();
});

describe("own-inbox reads (keyset pagination, own rows only)", () => {
  it("counts unread per user — never across users", async () => {
    const [adminUnread, receptionistUnread] = await Promise.all([
      withTenantTransaction(adminCtx, (tx) => countOwnUnread(tx, ADMIN_USER)),
      withTenantTransaction(receptionistCtx, (tx) =>
        countOwnUnread(tx, RECEPTIONIST_USER),
      ),
    ]);
    expect(adminUnread).toBe(3);
    expect(receptionistUnread).toBe(1);
  });

  it("walks the feed newest-first through the cursor and never leaks foreign rows", async () => {
    const first = await withTenantTransaction(adminCtx, (tx) =>
      listOwnInboxPage(tx, ADMIN_USER, { unreadOnly: false, limit: 2 }),
    );
    expect(first.items.map((item) => item.id)).toEqual([
      ADMIN_ROWS[0].id,
      ADMIN_ROWS[1].id,
    ]);
    expect(first.nextCursor).not.toBeNull();

    const second = await withTenantTransaction(adminCtx, (tx) =>
      listOwnInboxPage(tx, ADMIN_USER, {
        unreadOnly: false,
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      }),
    );
    expect(second.items.map((item) => item.id)).toEqual([ADMIN_ROWS[2].id]);
    expect(second.nextCursor).toBeNull();

    // The receptionist's row never appears in the admin's feed.
    const all = [...first.items, ...second.items].map((item) => item.id);
    expect(all).not.toContain(OTHER_ROW);
  });
});

describe("markRead / markAllRead — own-row enforcement", () => {
  it("marks only the caller's ids read; a foreign id is ignored, not an error", async () => {
    const target = ADMIN_ROWS[1].id;
    const updated = await withTenantTransaction(adminCtx, (tx) =>
      // The admin sneaks the receptionist's id into the batch.
      markOwnRead(tx, adminCtx, [target, OTHER_ROW]),
    );
    expect(updated).toBe(1); // only the admin's own row flipped

    const { rows } = await superPool.query<{
      id: string;
      read_at: Date | null;
    }>(
      `SELECT id, read_at FROM notifications
        WHERE institute_id = $1 AND id = ANY($2::uuid[])`,
      [INSTITUTE, [target, OTHER_ROW]],
    );
    expect(rows.find((r) => r.id === target)?.read_at).not.toBeNull();
    expect(rows.find((r) => r.id === OTHER_ROW)?.read_at).toBeNull();
  });

  it("mark-read is idempotent: an already-read row does not flip again", async () => {
    const updated = await withTenantTransaction(adminCtx, (tx) =>
      markOwnRead(tx, adminCtx, [ADMIN_ROWS[1].id]),
    );
    expect(updated).toBe(0);
  });

  it("markAllRead clears the caller's unread rows and nobody else's", async () => {
    const updated = await withTenantTransaction(adminCtx, (tx) =>
      markAllOwnRead(tx, adminCtx),
    );
    expect(updated).toBe(2); // the two still-unread admin rows

    const [adminUnread, receptionistUnread] = await Promise.all([
      withTenantTransaction(adminCtx, (tx) => countOwnUnread(tx, ADMIN_USER)),
      withTenantTransaction(receptionistCtx, (tx) =>
        countOwnUnread(tx, RECEPTIONIST_USER),
      ),
    ]);
    expect(adminUnread).toBe(0);
    expect(receptionistUnread).toBe(1); // untouched

    // unreadOnly feed is now empty for the admin.
    const unreadPage = await withTenantTransaction(adminCtx, (tx) =>
      listOwnInboxPage(tx, ADMIN_USER, { unreadOnly: true, limit: 10 }),
    );
    expect(unreadPage.items).toEqual([]);
    expect(unreadPage.nextCursor).toBeNull();
  });
});

describe("preference toggle round-trip (self-service upsert)", () => {
  it("creates, reads back, and updates the caller's own preference row", async () => {
    await withTenantTransaction(adminCtx, (tx) =>
      setOwnPreference(tx, adminCtx, {
        channel: "sms",
        category: "all",
        optedOut: true,
      }),
    );
    let prefs = await withTenantTransaction(adminCtx, (tx) =>
      listOwnPreferences(tx, adminCtx),
    );
    expect(prefs).toEqual([
      { channel: "sms", category: "all", optedOut: true, mutedUntil: null },
    ]);

    // Toggle back on: the SAME row updates (unique upsert), no duplicate.
    await withTenantTransaction(adminCtx, (tx) =>
      setOwnPreference(tx, adminCtx, {
        channel: "sms",
        category: "all",
        optedOut: false,
      }),
    );
    prefs = await withTenantTransaction(adminCtx, (tx) =>
      listOwnPreferences(tx, adminCtx),
    );
    expect(prefs).toEqual([
      { channel: "sms", category: "all", optedOut: false, mutedUntil: null },
    ]);

    // Strictly self-scoped: the other user sees nothing.
    const otherPrefs = await withTenantTransaction(receptionistCtx, (tx) =>
      listOwnPreferences(tx, receptionistCtx),
    );
    expect(otherPrefs).toEqual([]);

    const { rows } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM notification_preferences
        WHERE institute_id = $1`,
      [INSTITUTE],
    );
    expect(rows[0]?.n).toBe("1");
  });
});
