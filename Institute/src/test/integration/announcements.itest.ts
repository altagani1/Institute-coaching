import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addDaysCivil, todayInZone } from "@/lib/dates";
import { newId } from "@/lib/ids";
import { blindIndex, encryptPii } from "@/server/crypto/pii";
import type { TenantContext } from "@/server/db/tenant";
import { dispatchAnnouncementsForInstitute } from "@/server/jobs/dispatch-announcements";
import {
  getAnnouncementDetail,
  listAnnouncements,
} from "@/server/services/announcements/read";
import {
  createAnnouncement,
  markAnnouncementRead,
  previewAnnouncementAudience,
  publishAnnouncementNow,
  updateDraftAnnouncement,
} from "@/server/services/announcements/service";
import { drainOutbox } from "@/server/services/notifications/dispatcher";
import { createSuperPool, runtimeUrl, superUrl } from "@/test/integration/db";

/**
 * ANNOUNCEMENTS end-to-end against real Postgres + RLS (08 §3):
 *
 * - audience resolution (binding algorithm §3.2): a class with two sections
 *   resolves to the EXACT guardian set; siblings sharing one phone dedupe to
 *   one SMS target; out-of-audience students never appear;
 * - publish-now → engine fan-out: unique guardian phones by SMS (LOG driver
 *   inline), teachers in-app; empty audiences are rejected (ANN_AUDIENCE_EMPTY);
 * - publisher claim idempotency: a due schedule publishes exactly once
 *   across repeated ticks (conditional-UPDATE claim + event dedupe key);
 * - expiry: past-`expires_at` published rows flip to expired;
 * - draft lifecycle: target replacement on edit, `ANN_ALREADY_SENT` after
 *   publish, and the publish-time target re-stamp (mirror-entry guarantee);
 * - read tracking: `announcement_reads` upsert is idempotent and feeds the
 *   admin read rate.
 */

const INSTITUTE = "0197f400-0000-7000-8000-00000000000a";
const ADMIN_USER = "0197f400-0000-7000-8000-0000000000e1";
const TEACHER_USER = "0197f400-0000-7000-8000-0000000000e2";
const RECEPTIONIST_USER = "0197f400-0000-7000-8000-0000000000e3";

const SESSION = "0197f400-0000-7000-8000-0000000000a1";
const BATCH = "0197f400-0000-7000-8000-0000000000b1";
const CLS_9 = "0197f400-0000-7000-8000-0000000000c1";
const SEC_A = "0197f400-0000-7000-8000-0000000000d1";
const SEC_B = "0197f400-0000-7000-8000-0000000000d2";
const CLS_EMPTY = "0197f400-0000-7000-8000-0000000000c2";

// S1 (9-A) and S2 (9-B) are siblings sharing one guardian phone; S3 (9-A)
// has its own; S4 sits in a different class entirely (must never appear).
const S1 = "0197f400-0000-7000-8000-0000000000f1";
const S2 = "0197f400-0000-7000-8000-0000000000f2";
const S3 = "0197f400-0000-7000-8000-0000000000f3";
const S4 = "0197f400-0000-7000-8000-0000000000f4";
const CLS_OTHER = "0197f400-0000-7000-8000-0000000000c3";
const SEC_OTHER = "0197f400-0000-7000-8000-0000000000d3";

const SHARED_PHONE = "+923001234501";
const S3_PHONE = "+923001234502";
const S4_PHONE = "+923001234503";

const FIX_HLC = "0000000000000-0000-FIX";
// Emission stamps occurred_at / next_attempt_at with the REAL clock (emitEvent
// `new Date()` + the DB default `now()`), so drain clocks must be anchored to
// it: 12:00 PKT TOMORROW is strictly after every emission in this file on any
// host timezone (claim is `next_attempt_at <= now`; Asia/Karachi is fixed
// UTC+5), and outside the default 21→8 quiet window.
const NOON = new Date(
  `${addDaysCivil(todayInZone("Asia/Karachi"), 1)}T07:00:00.000Z`,
);

const adminCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: ADMIN_USER,
  role: "admin",
  requestId: "req_ann_admin",
};
const teacherCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: TEACHER_USER,
  role: "teacher",
  requestId: "req_ann_teacher",
};
const receptionistCtx: TenantContext = {
  instituteId: INSTITUTE,
  userId: RECEPTIONIST_USER,
  role: "receptionist",
  requestId: "req_ann_reception",
};

let superPool: Pool;

beforeAll(async () => {
  process.env.DATABASE_URL = runtimeUrl();
  process.env.DIRECT_URL = superUrl();
  process.env.AUTH_SECRET ??= "itest-secret";
  process.env.AUTH_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "itest-cron";
  process.env.NEXT_PUBLIC_APP_URL ??= "http://localhost:3000";
  // Degrade-path preconditions: no QStash (inline SMS), no VAPID (push skip).
  delete process.env.QSTASH_TOKEN;
  delete process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;

  superPool = createSuperPool();
  const now = new Date();

  await superPool.query(
    `INSERT INTO institutes (id, name, slug, status, created_at, updated_at, version)
     VALUES ($1, 'Announce Institute', 'ann-itest', 'active', $2, $2, 1)`,
    [INSTITUTE, now],
  );
  // The service allocates row_versions (category R writes) — counter required.
  await superPool.query(
    `INSERT INTO institute_sync_counters (institute_id, last_version, epoch)
     VALUES ($1, 1000, 1)`,
    [INSTITUTE],
  );
  await superPool.query(
    `INSERT INTO institute_settings (id, institute_id, timezone, created_at, updated_at,
                                     version, row_version, hlc)
     VALUES ($1, $2, 'Asia/Karachi', $3, $3, 1, 1, $4)`,
    [newId(), INSTITUTE, now, FIX_HLC],
  );
  for (const [id, role, email, name] of [
    [ADMIN_USER, "admin", "admin@ann.itest", "Admin"],
    [TEACHER_USER, "teacher", "teacher@ann.itest", "Khalid Mehmood"],
    [RECEPTIONIST_USER, "receptionist", "reception@ann.itest", "Rabia Khan"],
  ] as const) {
    await superPool.query(
      `INSERT INTO users (id, institute_id, role, email, password_hash, full_name,
                          created_at, updated_at, version)
       VALUES ($1, $2, $3::user_role, $4, 'x', $5, $6, $6, 1)`,
      [id, INSTITUTE, role, email, name, now],
    );
  }

  await superPool.query(
    `INSERT INTO academic_sessions (id, institute_id, name, start_date, end_date,
                                    is_current, created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, '2026-27', '2026-04-01', '2027-03-31', true, $3, $3, 1, 1, $4)`,
    [SESSION, INSTITUTE, now, FIX_HLC],
  );
  await superPool.query(
    `INSERT INTO batches (id, institute_id, academic_session_id, name, status,
                          created_at, updated_at, version, row_version, hlc)
     VALUES ($1, $2, $3, '2026-27', 'active', $4, $4, 1, 2, $5)`,
    [BATCH, INSTITUTE, SESSION, now, FIX_HLC],
  );
  for (const [id, name, order] of [
    [CLS_9, "9th", 11],
    [CLS_EMPTY, "O-Level", 13],
    [CLS_OTHER, "10th", 12],
  ] as const) {
    await superPool.query(
      `INSERT INTO classes (id, institute_id, name, level_order, created_at,
                            updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $5, 1, 3, $6)`,
      [id, INSTITUTE, name, order, now, FIX_HLC],
    );
  }
  for (const [id, classId, name] of [
    [SEC_A, CLS_9, "A"],
    [SEC_B, CLS_9, "B"],
    [SEC_OTHER, CLS_OTHER, "A"],
  ] as const) {
    await superPool.query(
      `INSERT INTO sections (id, institute_id, class_id, name, capacity,
                             created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, 40, $5, $5, 1, 4, $6)`,
      [id, INSTITUTE, classId, name, now, FIX_HLC],
    );
  }

  let rv = 5;
  const students: Array<[string, string, string, string, string]> = [
    // [studentId, classId, sectionId, name, phone]
    [S1, CLS_9, SEC_A, "Hassan Iqbal", SHARED_PHONE],
    [S2, CLS_9, SEC_B, "Hina Iqbal", SHARED_PHONE],
    [S3, CLS_9, SEC_A, "Zoya Tariq", S3_PHONE],
    [S4, CLS_OTHER, SEC_OTHER, "Bilal Shah", S4_PHONE],
  ];
  for (const [studentId, classId, sectionId, name, phone] of students) {
    await superPool.query(
      `INSERT INTO students (id, institute_id, full_name, gender, created_at,
                             updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'female', $4, $4, 1, $5, $6)`,
      [studentId, INSTITUTE, name, now, rv++, FIX_HLC],
    );
    await superPool.query(
      `INSERT INTO enrollments (id, institute_id, student_id, class_id, section_id,
                                batch_id, status, enrolled_on, created_at, updated_at,
                                version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', '2026-04-01', $7, $7, 1, $8, $9)`,
      [newId(), INSTITUTE, studentId, classId, sectionId, BATCH, now, rv++, FIX_HLC],
    );
    const guardianId = newId();
    await superPool.query(
      `INSERT INTO guardians (id, institute_id, student_id, full_name, relationship,
                              is_primary, created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, 'Guardian', 'father', true, $4, $4, 1, $5, $6)`,
      [guardianId, INSTITUTE, studentId, now, rv++, FIX_HLC],
    );
    await superPool.query(
      `INSERT INTO student_phones (id, institute_id, student_id, guardian_id, phone_enc,
                                   phone_hash, phone_last4, is_primary, sms_enabled,
                                   created_at, updated_at, version, row_version, hlc)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, true, $8, $8, 1, $9, $10)`,
      [
        newId(),
        INSTITUTE,
        studentId,
        guardianId,
        encryptPii(phone),
        blindIndex(phone),
        phone.slice(-4),
        now,
        rv++,
        FIX_HLC,
      ],
    );
  }
});

afterAll(async () => {
  await superPool.end();
});

/* -------------------------------------------------------------------------- *
 * Audience resolution (08 §3.2 — the shared resolver behind preview + publish)
 * -------------------------------------------------------------------------- */

describe("audience resolution", () => {
  it("class target (2 sections) → exact guardian set with sibling phone dedupe", async () => {
    const preview = await previewAnnouncementAudience(adminCtx, {
      targets: [{ targetType: "class", classId: CLS_9 }],
    });
    // 3 students in 9th across sections A+B, but the siblings share a phone.
    expect(preview.students).toBe(3);
    expect(preview.parents).toBe(2);
    expect(preview.teachers).toBe(0);
    expect(preview.sampleStudents).toEqual(
      expect.arrayContaining(["Hassan Iqbal", "Hina Iqbal", "Zoya Tariq"]),
    );
    expect(preview.sampleStudents).not.toContain("Bilal Shah");
  });

  it("teachers + section targets combine (OR-union)", async () => {
    const preview = await previewAnnouncementAudience(adminCtx, {
      targets: [
        { targetType: "teachers" },
        { targetType: "section", classId: CLS_9, sectionId: SEC_A },
      ],
    });
    expect(preview.students).toBe(2); // S1 + S3 in 9-A only
    expect(preview.parents).toBe(2); // distinct phones
    expect(preview.teachers).toBe(1);
  });
});

/* -------------------------------------------------------------------------- *
 * Publish now → engine fan-out
 * -------------------------------------------------------------------------- */

describe("publish now → fan-out", () => {
  it("SMS to unique guardian phones (LOG driver), in-app to teachers", async () => {
    const { announcementId, status } = await createAnnouncement(adminCtx, {
      title: "PTM Friday",
      body: "Parent-teacher meeting at 10am.",
      sendSms: true,
      targets: [
        { targetType: "class", classId: CLS_9 },
        { targetType: "teachers" },
      ],
      mode: "now",
    });
    expect(status).toBe("published");

    const stats = await drainOutbox({
      now: NOON,
      instituteId: INSTITUTE,
      requestId: "req_ann_drain",
    });
    expect(stats.processed).toBe(1);
    expect(stats.dead).toBe(0);

    const { rows } = await superPool.query<{
      channel: string;
      status: string;
      phone_e164: string | null;
      recipient_user_id: string | null;
      title: string | null;
      body: string;
    }>(
      `SELECT n.channel, n.status, n.phone_e164, n.recipient_user_id, n.title, n.body
         FROM notifications n
         JOIN outbox_events e ON e.id = n.event_id
        WHERE n.institute_id = $1 AND e.entity_id = $2
        ORDER BY n.channel, n.phone_e164`,
      [INSTITUTE, announcementId],
    );

    const sms = rows.filter((r) => r.channel === "sms");
    // Exactly TWO physical SMS: the siblings' shared phone deduped to one.
    expect(sms.map((r) => r.phone_e164)).toEqual([SHARED_PHONE, S3_PHONE]);
    for (const row of sms) {
      expect(row.status).toBe("sent"); // LOG driver inline (QStash unset)
      expect(row.body).toBe("PTM Friday: Parent-teacher meeting at 10am.");
    }
    expect(sms.map((r) => r.phone_e164)).not.toContain(S4_PHONE);

    const inApp = rows.filter((r) => r.channel === "in_app");
    expect(inApp).toHaveLength(1);
    expect(inApp[0]).toMatchObject({
      status: "sent", // the row IS the delivery
      recipient_user_id: TEACHER_USER,
      title: "PTM Friday",
    });

    const push = rows.filter((r) => r.channel === "push");
    expect(push).toHaveLength(1);
    expect(push[0]?.status).toBe("skipped"); // VAPID unset → graceful degrade

    // List shows reach from the same rows.
    const list = await listAnnouncements(adminCtx);
    const item = list.find((a) => a.id === announcementId);
    expect(item).toMatchObject({ smsReach: 2, inAppReach: 1 });
  });

  it("rejects an audience that resolves to nobody (ANN_AUDIENCE_EMPTY)", async () => {
    await expect(
      createAnnouncement(adminCtx, {
        title: "Nobody hears this",
        body: "Empty class.",
        sendSms: true,
        targets: [{ targetType: "class", classId: CLS_EMPTY }],
        mode: "now",
      }),
    ).rejects.toMatchObject({ code: "ANN_AUDIENCE_EMPTY" });
  });
});

/* -------------------------------------------------------------------------- *
 * Publisher job: claim idempotency + expiry
 * -------------------------------------------------------------------------- */

describe("dispatch-announcements publisher", () => {
  it("claims a due schedule exactly once across repeated ticks", async () => {
    const { announcementId } = await createAnnouncement(adminCtx, {
      title: "Scheduled notice",
      body: "Goes out at 9.",
      sendSms: false,
      targets: [{ targetType: "teachers" }],
      mode: "schedule",
      publishAt: "2999-01-01T04:00:00.000Z",
    });
    // Make it due (the schedule was validated as future at creation).
    await superPool.query(
      `UPDATE announcements SET publish_at = $2 WHERE id = $1`,
      [announcementId, new Date(NOON.getTime() - 60_000)],
    );

    const first = await dispatchAnnouncementsForInstitute(
      INSTITUTE,
      NOON,
      "req_ann_job1",
    );
    expect(first.published).toBe(1);

    const second = await dispatchAnnouncementsForInstitute(
      INSTITUTE,
      NOON,
      "req_ann_job2",
    );
    expect(second.published).toBe(0);

    // Exactly ONE published event exists for the announcement (dedupe chain
    // link 2 — even a forced re-emit would collapse on the dedupe key).
    const { rows: events } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events
        WHERE institute_id = $1 AND entity_id = $2`,
      [INSTITUTE, announcementId],
    );
    expect(events[0]?.n).toBe("1");

    const { rows: status } = await superPool.query<{ status: string }>(
      `SELECT status FROM announcements WHERE id = $1`,
      [announcementId],
    );
    expect(status[0]?.status).toBe("published");
  });

  it("flips published rows past expires_at to expired", async () => {
    const { announcementId } = await createAnnouncement(adminCtx, {
      title: "Short-lived",
      body: "Expires soon.",
      sendSms: false,
      targets: [{ targetType: "teachers" }],
      mode: "now",
      expiresAt: "2999-01-01T04:00:00.000Z",
    });
    await superPool.query(
      `UPDATE announcements SET expires_at = $2 WHERE id = $1`,
      [announcementId, new Date(NOON.getTime() - 60_000)],
    );

    const result = await dispatchAnnouncementsForInstitute(
      INSTITUTE,
      NOON,
      "req_ann_job3",
    );
    expect(result.expired).toBeGreaterThanOrEqual(1);

    const { rows } = await superPool.query<{ status: string }>(
      `SELECT status FROM announcements WHERE id = $1`,
      [announcementId],
    );
    expect(rows[0]?.status).toBe("expired");
  });
});

/* -------------------------------------------------------------------------- *
 * Draft lifecycle + the publish-time target re-stamp
 * -------------------------------------------------------------------------- */

describe("draft lifecycle", () => {
  it("receptionist drafts; edit replaces targets; publish re-stamps + freezes", async () => {
    const { announcementId, status } = await createAnnouncement(receptionistCtx, {
      title: "Holiday notice",
      body: "Closed Monday.",
      sendSms: false,
      targets: [{ targetType: "all_students" }],
      mode: "draft",
    });
    expect(status).toBe("draft");

    // Receptionist cannot publish (approval is the A gate, admin-only).
    await expect(
      publishAnnouncementNow(receptionistCtx, { announcementId }),
    ).rejects.toMatchObject({ code: "PERM_FORBIDDEN" });

    // Admin edit replaces the target set in full (safe hard delete — drafts
    // are excluded from the pull predicate, no mirror ever saw these rows).
    await updateDraftAnnouncement(adminCtx, {
      announcementId,
      title: "Holiday notice",
      body: "Closed Monday.",
      sendSms: false,
      targets: [
        { targetType: "teachers" },
        { targetType: "section", classId: CLS_9, sectionId: SEC_B },
      ],
    });
    const { rows: targets } = await superPool.query<{
      target_type: string;
      row_version: string;
    }>(
      `SELECT target_type, row_version::text FROM announcement_targets
        WHERE announcement_id = $1 ORDER BY target_type`,
      [announcementId],
    );
    expect(targets.map((t) => t.target_type)).toEqual(["section", "teachers"]);
    const preStampVersions = targets.map((t) => BigInt(t.row_version));

    await publishAnnouncementNow(adminCtx, { announcementId });

    // Mirror-entry guarantee: publishing re-stamps the targets with FRESH
    // row_versions so cursor-based pulls deliver them once visible.
    const { rows: restamped } = await superPool.query<{ row_version: string }>(
      `SELECT row_version::text FROM announcement_targets
        WHERE announcement_id = $1`,
      [announcementId],
    );
    for (const row of restamped) {
      for (const old of preStampVersions) {
        expect(BigInt(row.row_version)).toBeGreaterThan(old);
      }
    }

    // Published rows are immutable records (corrections are new announcements).
    await expect(
      updateDraftAnnouncement(adminCtx, {
        announcementId,
        title: "Edited after send",
        body: "Nope.",
        sendSms: false,
        targets: [{ targetType: "teachers" }],
      }),
    ).rejects.toMatchObject({ code: "ANN_ALREADY_SENT" });
  });
});

/* -------------------------------------------------------------------------- *
 * Read tracking (08 §3.3 fire-and-forget upsert)
 * -------------------------------------------------------------------------- */

describe("read tracking", () => {
  it("upserts once per (announcement, user) and feeds the read rate", async () => {
    const { announcementId } = await createAnnouncement(adminCtx, {
      title: "Read me",
      body: "Please.",
      sendSms: false,
      targets: [{ targetType: "teachers" }],
      mode: "now",
    });
    await drainOutbox({ now: NOON, instituteId: INSTITUTE, requestId: "req_ann_drain2" });

    const first = await markAnnouncementRead(teacherCtx, { announcementId });
    expect(first.recorded).toBe(true);
    const second = await markAnnouncementRead(teacherCtx, { announcementId });
    expect(second.recorded).toBe(false);

    const { rows } = await superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM announcement_reads WHERE announcement_id = $1`,
      [announcementId],
    );
    expect(rows[0]?.n).toBe("1");

    const detail = await getAnnouncementDetail(adminCtx, announcementId);
    expect(detail.readCount).toBe(1);
    expect(detail.reads[0]).toMatchObject({
      userId: TEACHER_USER,
      fullName: "Khalid Mehmood",
    });
    expect(detail.inAppReach).toBe(1);
    expect(detail.readRate).toBe(1);
  });
});
