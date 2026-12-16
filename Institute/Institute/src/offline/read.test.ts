import { describe, expect, it } from "vitest";
import { newId } from "@/lib/ids";
import { MUTATION_TYPES, toHlcString } from "@/lib/sync-protocol";
import type { OfflineDb, OutboxStatus } from "@/offline/db";
import { deriveRecordSyncStatus } from "@/offline/read";
import { createTestDb } from "@/offline/test-kit";

// deriveRecordSyncStatus is the pure core behind useRecordSyncStatus
// (05 §5.4); the hook itself is a thin useLiveQuery wrapper.

const HLC = toHlcString({
  physical: 1_753_500_000_000,
  logical: 0,
  deviceId: "K7QX",
});

async function addOutboxEntry(
  db: OfflineDb,
  entityId: string,
  status: OutboxStatus,
): Promise<number> {
  return db.outbox.add({
    type: MUTATION_TYPES.masterUpdate,
    opSchema: 1,
    args: {},
    hlc: HLC,
    entityIds: [entityId],
    enqueuedAt: "2026-07-26T10:00:00.000Z",
    status,
    attempts: 0,
  });
}

describe("deriveRecordSyncStatus", () => {
  it("returns 'synced' with no queue membership and a canonical row", async () => {
    const db = createTestDb();
    const id = newId();
    expect(await deriveRecordSyncStatus(db, id)).toBe("synced");
    expect(
      await deriveRecordSyncStatus(db, id, { id, version: 4 }),
    ).toBe("synced");
  });

  it("returns 'pending' for queued work or an optimistic _pending row", async () => {
    const db = createTestDb();
    const id = newId();
    await addOutboxEntry(db, id, "pending");
    expect(await deriveRecordSyncStatus(db, id)).toBe("pending");

    const optimisticOnly = newId();
    expect(
      await deriveRecordSyncStatus(db, optimisticOnly, {
        id: optimisticOnly,
        _pending: true,
      }),
    ).toBe("pending");
  });

  it("inflight entries still read as 'pending' (not yet acked)", async () => {
    const db = createTestDb();
    const id = newId();
    await addOutboxEntry(db, id, "inflight");
    expect(await deriveRecordSyncStatus(db, id)).toBe("pending");
  });

  it("returns 'parked' when any queued entry for the entity is parked", async () => {
    const db = createTestDb();
    const id = newId();
    await addOutboxEntry(db, id, "pending");
    await addOutboxEntry(db, id, "parked");
    expect(await deriveRecordSyncStatus(db, id)).toBe("parked");
  });

  it("returns 'failed' when a dead letter references the entity — dead wins", async () => {
    const db = createTestDb();
    const id = newId();
    await addOutboxEntry(db, id, "pending");
    await db.outbox_dead.put({
      mutationId: 99,
      type: MUTATION_TYPES.masterUpdate,
      opSchema: 1,
      args: {},
      hlc: HLC,
      entityIds: [id],
      enqueuedAt: "2026-07-26T10:00:00.000Z",
      status: "dead",
      attempts: 1,
      error: { code: "VAL_INVALID_INPUT", message: "bad" },
      deadAt: "2026-07-26T10:05:00.000Z",
    });
    expect(await deriveRecordSyncStatus(db, id)).toBe("failed");
  });

  it("returns 'held' from the mirror row once the queue has drained (G1)", async () => {
    const db = createTestDb();
    const id = newId();
    expect(
      await deriveRecordSyncStatus(db, id, { id, status: "held" }),
    ).toBe("held");
    // Queue membership outranks the mirror status while still draining.
    await addOutboxEntry(db, id, "pending");
    expect(
      await deriveRecordSyncStatus(db, id, { id, status: "held" }),
    ).toBe("pending");
  });

  it("scopes status to the entity via the multi-entry index", async () => {
    const db = createTestDb();
    const id = newId();
    const unrelated = newId();
    await addOutboxEntry(db, unrelated, "pending");
    expect(await deriveRecordSyncStatus(db, id)).toBe("synced");
  });
});
