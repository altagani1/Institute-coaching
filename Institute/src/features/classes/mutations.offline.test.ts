import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Side-effect registration: master.* pair + Stage-C whitelist + this module's
// academic_sessions contribution (the import under test).
import "@/offline/bootstrap-registrations";

import { MUTATION_TYPES } from "@/lib/sync-protocol";
import { isMasterTableWhitelisted } from "@/offline/mutation-registry";
import { disposeSyncClient } from "@/offline/sync-client";
import type { OfflineDb } from "@/offline/db";
import {
  createTestDb,
  seedRegisteredDevice,
  seedSession,
} from "@/offline/test-kit";

import {
  enqueueCreateClass,
  enqueueCreateSection,
  enqueueCreateSessionWithBatch,
  enqueueUpdateSection,
} from "@/features/classes/mutations.offline";
import { enqueueCreateSubject } from "@/features/subjects/mutations.offline";

/**
 * Classes/subjects offline write path: the typed enqueuers must produce
 * schema-valid `master.*` args (wire snake_case), pass parking-aware
 * `entityIds`, and land optimistic `_pending` mirror rows — the exact wire
 * shape the walking-skeleton itest pushes through the real server core.
 */

let db: OfflineDb;

beforeEach(async () => {
  db = createTestDb();
  await seedRegisteredDevice(db);
  await seedSession(db, { role: "admin" });
});

afterEach(() => {
  disposeSyncClient(db.name); // clear the engine's debounce/backoff timers
  db.close();
});

describe("master-table whitelist contribution", () => {
  it("registers academic_sessions on top of the Stage-C tables", () => {
    for (const table of [
      "classes",
      "sections",
      "batches",
      "subjects",
      "academic_sessions",
    ]) {
      expect(isMasterTableWhitelisted(table), table).toBe(true);
    }
  });
});

describe("classes enqueuers", () => {
  it("enqueueCreateClass queues master.create with snake_case data + optimistic row", async () => {
    const { classId } = await enqueueCreateClass(db, {
      name: "9th",
      levelOrder: 11,
    });

    const entries = await db.outbox.toArray();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: "master.create",
      status: "pending",
      entityIds: [classId],
      args: {
        table: "classes",
        id: classId,
        data: { name: "9th", level_order: 11 },
      },
    });

    expect(await db.classes.get(classId)).toMatchObject({
      name: "9th",
      level_order: 11,
      _pending: true,
    });
  });

  it("enqueueCreateSection parks behind its class via entityIds", async () => {
    const { classId } = await enqueueCreateClass(db, {
      name: "10th",
      levelOrder: 12,
    });
    const { sectionId } = await enqueueCreateSection(db, {
      classId,
      name: "A",
      capacity: 40,
    });

    const entry = await db.outbox
      .where("entityIds")
      .equals(sectionId)
      .first();
    expect(entry?.entityIds).toEqual([sectionId, classId]);
    expect(entry?.args).toMatchObject({
      table: "sections",
      id: sectionId,
      data: { class_id: classId, name: "A", capacity: 40 },
    });
  });

  it("enqueueUpdateSection sends only the changed snake_case fields", async () => {
    const { classId } = await enqueueCreateClass(db, {
      name: "11th",
      levelOrder: 13,
    });
    const { sectionId } = await enqueueCreateSection(db, {
      classId,
      name: "B",
      capacity: 40,
    });
    await enqueueUpdateSection(db, {
      id: sectionId,
      baseVersion: 1,
      changes: { capacity: 45 },
    });

    const entries = await db.outbox.toArray();
    const update = entries.find(
      (e) => e.type === MUTATION_TYPES.masterUpdate,
    );
    expect(update?.args).toMatchObject({
      table: "sections",
      id: sectionId,
      baseVersion: 1,
      changedFields: { capacity: 45 },
    });
    // Optimistic merge over the earlier optimistic create.
    expect(await db.sections.get(sectionId)).toMatchObject({
      capacity: 45,
      _pending: true,
    });
  });

  it("rejects invalid input before anything is queued", async () => {
    await expect(
      enqueueCreateClass(db, { name: "", levelOrder: 11 }),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(await db.outbox.count()).toBe(0);
  });
});

describe("session + batch wizard enqueuer", () => {
  it("queues the session then the batch, chained by entityIds", async () => {
    const { sessionId, batchId } = await enqueueCreateSessionWithBatch(db, {
      name: "2027-28",
      startDate: "2027-04-01",
      endDate: "2028-03-31",
    });

    const entries = await db.outbox.orderBy(":id").toArray();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.args).toMatchObject({
      table: "academic_sessions",
      id: sessionId,
      data: {
        name: "2027-28",
        start_date: "2027-04-01",
        end_date: "2028-03-31",
      },
    });
    // The batch parks if the session dead-letters (poison-chain isolation).
    expect(entries[1]?.entityIds).toEqual([batchId, sessionId]);
    expect(entries[1]?.args).toMatchObject({
      table: "batches",
      id: batchId,
      data: {
        academic_session_id: sessionId,
        name: "2027-28",
        status: "active",
      },
    });

    expect(await db.academic_sessions.get(sessionId)).toMatchObject({
      name: "2027-28",
      _pending: true,
    });
    expect(await db.batches.get(batchId)).toMatchObject({
      status: "active",
      _pending: true,
    });
  });

  it("rejects an inverted date range", async () => {
    await expect(
      enqueueCreateSessionWithBatch(db, {
        name: "Backwards",
        startDate: "2028-03-31",
        endDate: "2027-04-01",
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(await db.outbox.count()).toBe(0);
  });
});

describe("subjects enqueuer", () => {
  it("uppercases the code at the Zod boundary (07 §2.7)", async () => {
    const { subjectId } = await enqueueCreateSubject(db, {
      name: "Physics",
      code: "phy-11",
    });
    const entry = await db.outbox.toArray();
    expect(entry[0]?.args).toMatchObject({
      table: "subjects",
      id: subjectId,
      data: { name: "Physics", code: "PHY-11" },
    });
  });
});
