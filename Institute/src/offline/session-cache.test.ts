import { describe, expect, it } from "vitest";
import { MUTATION_TYPES, mutationType } from "@/lib/sync-protocol";
import {
  CAPTURE_ONLY_MUTATION_TYPES,
  clearSessionSnapshot,
  computeOfflineGraceUntil,
  decryptSensitive,
  encryptSensitive,
  getOfflineAccess,
  getOfflineSession,
  isCaptureOnly,
  isWithinOfflineGrace,
  mayEnqueueOffline,
  mayPushOffline,
  OFFLINE_GRACE_MS,
  SESSION_SNAPSHOT_KEY,
  snapshotSession,
} from "@/offline/session-cache";
import { createTestDb, seedSession, T0 } from "@/offline/test-kit";

const DAY_MS = 24 * 60 * 60 * 1_000;

describe("grace-window math", () => {
  it("grants exactly 14 offline days (sync-decision §7)", () => {
    expect(OFFLINE_GRACE_MS).toBe(14 * DAY_MS);
    expect(computeOfflineGraceUntil(T0)).toBe(
      new Date(T0 + 14 * DAY_MS).toISOString(),
    );
  });

  it("isWithinOfflineGrace is inclusive of the boundary instant", async () => {
    const db = createTestDb();
    const snapshot = await seedSession(db, {}, () => T0);
    expect(isWithinOfflineGrace(snapshot, T0)).toBe(true);
    expect(isWithinOfflineGrace(snapshot, T0 + 14 * DAY_MS)).toBe(true);
    expect(isWithinOfflineGrace(snapshot, T0 + 14 * DAY_MS + 1)).toBe(false);
  });
});

describe("snapshot persistence", () => {
  it("round-trips the snapshot written at refresh", async () => {
    const db = createTestDb();
    const written = await seedSession(db, { role: "teacher" }, () => T0);
    const read = await getOfflineSession(db);
    expect(read).toEqual(written);
    expect(read?.refreshedAt).toBe(new Date(T0).toISOString());
    expect(read?.offlineGraceUntil).toBe(
      new Date(T0 + OFFLINE_GRACE_MS).toISOString(),
    );
  });

  it("re-snapshotting renews the grace window", async () => {
    const db = createTestDb();
    await seedSession(db, {}, () => T0);
    const later = T0 + 10 * DAY_MS;
    const renewed = await seedSession(db, {}, () => later);
    expect(renewed.offlineGraceUntil).toBe(
      new Date(later + OFFLINE_GRACE_MS).toISOString(),
    );
  });

  it("treats a corrupt snapshot row as absent", async () => {
    const db = createTestDb();
    await db.session_cache.put({
      key: SESSION_SNAPSHOT_KEY,
      value: { userId: "not-a-uuid" },
    });
    expect(await getOfflineSession(db)).toBeUndefined();
    expect((await getOfflineAccess(db)).mode).toBe("none");
  });

  it("clearSessionSnapshot drops to mode 'none'", async () => {
    const db = createTestDb();
    await seedSession(db);
    await clearSessionSnapshot(db);
    expect((await getOfflineAccess(db)).mode).toBe("none");
  });

  it("rejects a snapshot with an unknown role at write time", async () => {
    const db = createTestDb();
    await expect(
      snapshotSession(db, {
        // @ts-expect-error unknown role must not persist
        role: "owner",
        userId: "0198a2f0-1111-7000-8000-000000000001",
        instituteId: "0198a2f0-1111-7000-8000-000000000002",
        permissionsVersion: 1,
        scopeVersion: 1,
      }),
    ).rejects.toThrow();
  });
});

describe("access modes (G3 capture-only policy)", () => {
  it("none → full → capture-only across the grace boundary", async () => {
    const db = createTestDb();
    expect((await getOfflineAccess(db)).mode).toBe("none");
    await seedSession(db, {}, () => T0);
    expect((await getOfflineAccess(db, () => T0 + 13 * DAY_MS)).mode).toBe(
      "full",
    );
    const expired = await getOfflineAccess(db, () => T0 + 15 * DAY_MS);
    expect(expired.mode).toBe("capture-only");
    expect(isCaptureOnly(expired)).toBe(true);
    expect(expired.session?.userId).toBeDefined();
  });

  it("capture-only allows exactly fee and attendance capture", async () => {
    const db = createTestDb();
    await seedSession(db, {}, () => T0);
    const expired = await getOfflineAccess(db, () => T0 + 15 * DAY_MS);
    expect(CAPTURE_ONLY_MUTATION_TYPES.size).toBe(2);
    expect(
      mayEnqueueOffline(expired, mutationType("fees.recordPayment")),
    ).toBe(true);
    expect(
      mayEnqueueOffline(expired, mutationType("attendance.markSheet")),
    ).toBe(true);
    expect(mayEnqueueOffline(expired, MUTATION_TYPES.masterUpdate)).toBe(
      false,
    );
    expect(mayEnqueueOffline(expired, MUTATION_TYPES.masterCreate)).toBe(
      false,
    );
  });

  it("full mode allows everything; none allows nothing", async () => {
    const db = createTestDb();
    await seedSession(db, {}, () => T0);
    const full = await getOfflineAccess(db, () => T0);
    expect(mayEnqueueOffline(full, MUTATION_TYPES.masterUpdate)).toBe(true);
    expect(
      mayEnqueueOffline(
        { mode: "none" },
        mutationType("fees.recordPayment"),
      ),
    ).toBe(false);
  });

  it("pushes are blocked outside full mode", async () => {
    const db = createTestDb();
    await seedSession(db, {}, () => T0);
    expect(mayPushOffline(await getOfflineAccess(db, () => T0))).toBe(true);
    expect(
      mayPushOffline(await getOfflineAccess(db, () => T0 + 15 * DAY_MS)),
    ).toBe(false);
    expect(mayPushOffline({ mode: "none" })).toBe(false);
  });
});

describe("at-rest crypto seam (stage-later identity impl)", () => {
  it("encrypt/decrypt round-trip as identity today", async () => {
    const value = "35202-1234567-1";
    const encrypted = await encryptSensitive(value);
    expect(await decryptSensitive(encrypted)).toBe(value);
    expect(encrypted).toBe(value); // identity until roadmap 47 lands
  });
});
