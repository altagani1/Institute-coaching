import { beforeEach, describe, expect, it } from "vitest";

import "@/features/attendance/mutations.offline";

import { MARK_SHEET_MUTATION_TYPE, type MarkSheetArgs } from "@/lib/attendance";
import { asCivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import type { OfflineDb, OutboxEntry } from "@/offline/db";
import { getRegisteredMutation } from "@/offline/mutation-registry";
import { enqueueMutation } from "@/offline/outbox";
import { getAckApplier } from "@/offline/sync-client";
import { createTestDb, seedRegisteredDevice, seedSession } from "@/offline/test-kit";

/**
 * Client wiring tests for `attendance.markSheet`: registration, the
 * optimistic mirror write, enqueue-time validation (ADR-9 — invalid payloads
 * never enter the outbox), and the ack applier's canonical-id adoption
 * (05 §4.4: "client drops _pending s_R; pull upserts s_T").
 */

const DATE = asCivilDate("2026-07-26");
const CLASS = newId();
const SECTION = newId();
const BATCH = newId();

function studentSheetArgs(overrides: Partial<MarkSheetArgs> = {}): MarkSheetArgs {
  return {
    sheetType: "student",
    sheetId: newId(),
    classId: CLASS,
    sectionId: SECTION,
    batchId: BATCH,
    date: DATE,
    entries: [],
    ...overrides,
  };
}

let db: OfflineDb;

beforeEach(async () => {
  db = createTestDb();
  await seedRegisteredDevice(db);
  await seedSession(db);
});

describe("attendance.markSheet client registration", () => {
  it("is registered with the mutation registry and has an ack applier", () => {
    expect(getRegisteredMutation(MARK_SHEET_MUTATION_TYPE)).toBeDefined();
    expect(getAckApplier(MARK_SHEET_MUTATION_TYPE)).toBeDefined();
  });

  it("optimistically writes the sheet + entries as _pending mirror rows", async () => {
    const student = newId();
    const entryId = newId();
    const args = studentSheetArgs({
      entries: [{ entryId, studentId: student, status: "absent", remarks: "sick" }],
    });
    await enqueueMutation(db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args,
      entityIds: [args.sheetId, entryId],
    });

    expect(await db.attendance_sheets.get(args.sheetId)).toMatchObject({
      sheet_type: "student",
      attendance_date: DATE,
      _pending: true,
    });
    expect(await db.attendance_entries.get(entryId)).toMatchObject({
      sheet_id: args.sheetId,
      student_id: student,
      status: "absent",
      remarks: "sick",
      _pending: true,
    });
  });

  it("rejects invalid args at enqueue — nothing enters the outbox", async () => {
    const student = newId();
    const args = studentSheetArgs({
      entries: [
        { entryId: newId(), studentId: student, status: "absent" },
        { entryId: newId(), studentId: student, status: "late" }, // duplicate subject
      ],
    });
    await expect(
      enqueueMutation(db, {
        type: MARK_SHEET_MUTATION_TYPE,
        args,
        entityIds: [args.sheetId],
      }),
    ).rejects.toMatchObject({ code: "VAL_INVALID_INPUT" });
    expect(await db.outbox.count()).toBe(0);
    expect(await db.attendance_sheets.count()).toBe(0);
  });
});

describe("attendance.markSheet ack applier", () => {
  async function enqueueAndTake(args: MarkSheetArgs): Promise<OutboxEntry> {
    await enqueueMutation(db, {
      type: MARK_SHEET_MUTATION_TYPE,
      args,
      entityIds: [args.sheetId, ...args.entries.map((entry) => entry.entryId)],
    });
    const entry = await db.outbox.orderBy(":id").last();
    if (entry === undefined) throw new Error("outbox entry missing");
    return entry;
  }

  it("clears _pending markers when the local sheet id IS canonical", async () => {
    const entryId = newId();
    const args = studentSheetArgs({
      entries: [{ entryId, studentId: newId(), status: "late" }],
    });
    const outboxEntry = await enqueueAndTake(args);

    const applier = getAckApplier(MARK_SHEET_MUTATION_TYPE);
    await applier?.(db, outboxEntry, {
      mutationId: outboxEntry.mutationId,
      status: "applied",
      effects: {
        sheetId: args.sheetId,
        entryIds: { [entryId]: entryId },
        rowVersions: ["1000"],
      },
    });

    const sheet = await db.attendance_sheets.get(args.sheetId);
    expect(sheet?._pending).toBeUndefined();
    expect(sheet?._hlc).toBeUndefined();
    expect((await db.attendance_entries.get(entryId))?._pending).toBeUndefined();
  });

  it("adopts the canonical sheet id from the natural-key merge (drops the local sheet, re-keys entries)", async () => {
    const canonicalSheet = newId();
    const canonicalEntry = newId();
    const entryId = newId();
    const student = newId();
    const args = studentSheetArgs({
      entries: [{ entryId, studentId: student, status: "leave" }],
    });
    const outboxEntry = await enqueueAndTake(args);

    const applier = getAckApplier(MARK_SHEET_MUTATION_TYPE);
    await applier?.(db, outboxEntry, {
      mutationId: outboxEntry.mutationId,
      status: "applied",
      effects: {
        sheetId: canonicalSheet,
        entryIds: { [entryId]: canonicalEntry },
        rowVersions: ["1001", "1002"],
      },
    });

    // The phantom second sheet is gone; the canonical id holds the row image.
    expect(await db.attendance_sheets.get(args.sheetId)).toBeUndefined();
    expect(await db.attendance_sheets.get(canonicalSheet)).toMatchObject({
      attendance_date: DATE,
    });
    expect(await db.attendance_entries.get(entryId)).toBeUndefined();
    expect(await db.attendance_entries.get(canonicalEntry)).toMatchObject({
      sheet_id: canonicalSheet,
      student_id: student,
      status: "leave",
    });
    expect(await db.attendance_sheets.count()).toBe(1);
    expect(await db.attendance_entries.count()).toBe(1);
  });

  it("leaves a NEWER local re-mark pending (its own ack will clear it)", async () => {
    const entryId = newId();
    const student = newId();
    const first = studentSheetArgs({
      entries: [{ entryId, studentId: student, status: "absent" }],
    });
    const firstOutbox = await enqueueAndTake(first);
    // Second save of the SAME sheet re-marks the row with a newer _hlc.
    await enqueueAndTake({
      ...first,
      entries: [{ entryId, studentId: student, status: "present" }],
    });

    const applier = getAckApplier(MARK_SHEET_MUTATION_TYPE);
    await applier?.(db, firstOutbox, {
      mutationId: firstOutbox.mutationId,
      status: "applied",
      effects: {
        sheetId: first.sheetId,
        entryIds: { [entryId]: entryId },
        rowVersions: ["1000"],
      },
    });

    // The first ack must NOT clear the second save's pending marker.
    expect((await db.attendance_sheets.get(first.sheetId))?._pending).toBe(true);
    expect((await db.attendance_entries.get(entryId))?._pending).toBe(true);
  });
});
