import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  applyEntryMerge,
  ATTENDANCE_STATUSES,
  planEntryMerge,
  type ExistingEntryState,
  type IncomingEntry,
} from "@/lib/attendance";
import {
  clampHlc,
  compareHlc,
  decodeHlc,
  encodeHlc,
  MAX_FUTURE_SKEW_MS,
  type Hlc,
} from "@/lib/hlc";
import {
  applyCellMerge,
  type ExistingCellState,
  type IncomingCell,
} from "@/lib/marks";
import { newId } from "@/lib/ids";
import { MUTATION_TYPES } from "@/lib/sync-protocol";
import { enqueueMutation } from "@/offline/outbox";
import { createTestDb, seedRegisteredDevice, seedSession } from "@/offline/test-kit";
import { planFieldMerge } from "@/server/services/sync/handlers/master-update";

/**
 * Merge-semantics property suite (05 §9 "Property-based" layer; roadmap
 * step 37 partial). This file deliberately crosses the client/server boundary
 * (lint override for tests): the convergence property runs the SERVER's pure
 * merge core (`planFieldMerge`, the exact function `masterUpdateHandler`
 * dispatches on) under generated multi-device histories, so a change to the
 * server merge rules fails here without a database.
 *
 * Three invariant families, per the Stage-C verification plan:
 *  (a) field-level LWW convergence — N concurrent `master.update`s across
 *      devices reach the same final row state under ANY push order;
 *  (b) the HLC clamp is one-sided — past-dated captures are preserved
 *      verbatim, only future skew is capped (sync-decision §6/§9);
 *  (c) the outbox `mutationId` sequence is gap-free and HLC-monotone under
 *      interleaved (and aborting) enqueues — the property the server's FIFO
 *      watermark protocol is built on (sync-decision §3.3/§5).
 */

/* -------------------------------------------------------------------------- *
 * (a) Field-level LWW convergence across devices and push orders
 * -------------------------------------------------------------------------- */

/** Whitelisted wire columns used as the generated field pool. */
const FIELD_POOL = ["name", "level_order", "capacity", "status"] as const;

interface SimUpdate {
  /** Concurrent captures: every device edited the same base row (v1). */
  baseVersion: number;
  hlc: Hlc;
  /** wire column → written value. */
  fields: Record<string, string>;
}

/** Server-side row state the merge loop reads and writes. */
interface SimRow {
  version: number;
  rowHlc: string;
  fieldHlc: Record<string, string>;
  values: Record<string, string>;
}

const INITIAL_ROW: SimRow = {
  version: 1,
  rowHlc: encodeHlc({ physical: 0, logical: 0, deviceId: "SEED" }),
  fieldHlc: {},
  values: {},
};

/**
 * Faithful reduction of `masterUpdateHandler`'s post-plan bookkeeping
 * (master-update.ts): plan via the real `planFieldMerge`; when nothing
 * applies the row is untouched (no version bump, no rowHlc advance);
 * otherwise winners write, `version` increments, `field_hlc` entries advance
 * to the incoming HLC and the row HLC becomes the newest write.
 */
function applyMasterUpdate(row: SimRow, update: SimUpdate): SimRow {
  const plan = planFieldMerge({
    baseVersion: update.baseVersion,
    currentVersion: row.version,
    rowHlc: row.rowHlc,
    fieldHlc: row.fieldHlc,
    hasFieldHlc: true,
    incoming: update.hlc,
    fields: Object.keys(update.fields),
  });
  if (plan.applied.length === 0) return row;
  const hlcString = encodeHlc(update.hlc);
  return {
    version: row.version + 1,
    rowHlc:
      compareHlc(update.hlc, decodeHlc(row.rowHlc)) > 0 ? hlcString : row.rowHlc,
    fieldHlc: {
      ...row.fieldHlc,
      ...Object.fromEntries(plan.applied.map((field) => [field, hlcString])),
    },
    values: {
      ...row.values,
      ...Object.fromEntries(
        plan.applied.map((field) => [field, update.fields[field] as string]),
      ),
    },
  };
}

/** Convergence targets: everything except `version`, which is a per-row edit
 *  COUNTER — how many arrivals applied at least one field is legitimately
 *  order-dependent (2 vs 3 edits), while the merged CONTENT is not. */
function converged(row: SimRow): Omit<SimRow, "version"> {
  const { version: _version, ...rest } = row;
  return rest;
}

/** One concurrent edit per device `D<i>` — distinct deviceIds make HLC ties
 *  impossible (`compareHlc` device tie-break), matching production where a
 *  device never reuses an HLC (nextHlc is strictly increasing). */
function updateArb(index: number): fc.Arbitrary<SimUpdate> {
  return fc
    .record({
      physical: fc.integer({ min: 1, max: 9_999_999 }),
      logical: fc.integer({ min: 0, max: 0xffff }),
      fields: fc.uniqueArray(fc.constantFrom(...FIELD_POOL), {
        minLength: 1,
        maxLength: FIELD_POOL.length,
      }),
    })
    .map(({ physical, logical, fields }) => ({
      baseVersion: 1,
      hlc: { physical, logical, deviceId: `D${index}` },
      fields: Object.fromEntries(fields.map((f) => [f, `v${index}:${f}`])),
    }));
}

function permutationArb(length: number): fc.Arbitrary<number[]> {
  const indices = Array.from({ length }, (_, i) => i);
  return fc.shuffledSubarray(indices, { minLength: length, maxLength: length });
}

const historyArb = fc
  .integer({ min: 2, max: 8 })
  .chain((deviceCount) =>
    fc.tuple(
      fc.tuple(
        ...Array.from({ length: deviceCount }, (_, index) => updateArb(index)),
      ),
      permutationArb(deviceCount),
      permutationArb(deviceCount),
    ),
  );

function foldHistory(updates: readonly SimUpdate[], order: readonly number[]): SimRow {
  return order.reduce(
    (row, index) => applyMasterUpdate(row, updates[index] as SimUpdate),
    INITIAL_ROW,
  );
}

describe("(a) field-LWW convergence (server merge core under generated histories)", () => {
  it("PROPERTY: any two push orders of N concurrent multi-field edits converge on identical content", () => {
    fc.assert(
      fc.property(historyArb, ([updates, orderX, orderY]) => {
        const finalX = foldHistory(updates, orderX);
        const finalY = foldHistory(updates, orderY);
        expect(converged(finalX)).toEqual(converged(finalY));

        // Oracle: per field the winner is the HLC-maximal writer — never the
        // arrival order (05 §4.2 "push order ≠ winner"); the row HLC is the
        // newest write overall.
        for (const field of FIELD_POOL) {
          const writers = updates.filter((u) => field in u.fields);
          if (writers.length === 0) {
            expect(finalX.values[field]).toBeUndefined();
            continue;
          }
          const winner = writers.reduce((a, b) =>
            compareHlc(a.hlc, b.hlc) > 0 ? a : b,
          );
          expect(finalX.values[field]).toBe(winner.fields[field]);
          expect(finalX.fieldHlc[field]).toBe(encodeHlc(winner.hlc));
        }
        const newest = updates.reduce((a, b) =>
          compareHlc(a.hlc, b.hlc) > 0 ? a : b,
        );
        expect(finalX.rowHlc).toBe(encodeHlc(newest.hlc));
      }),
      { numRuns: 300 },
    );
  });

  it("PROPERTY: replaying the entire history after it applied is a complete no-op (idempotent merge)", () => {
    fc.assert(
      fc.property(historyArb, ([updates, order]) => {
        const once = foldHistory(updates, order);
        const twice = order.reduce(
          (row, index) => applyMasterUpdate(row, updates[index] as SimUpdate),
          once,
        );
        // Full equality INCLUDING version: a replayed edit loses every field
        // (equal HLCs lose by design — idempotency answers replays before
        // merge runs) so it must not even bump the edit counter.
        expect(twice).toEqual(once);
      }),
      { numRuns: 300 },
    );
  });

  it("documents the non-FHLC degradation: whole-row LWW does NOT converge for disjoint concurrent edits", () => {
    // academic_sessions has no field_hlc pack (02): the stale path degrades
    // to whole-row LWW, which drops a disjoint older edit that a field-level
    // merge would keep. This is the accepted trade recorded in
    // master-update.ts — pinned here so nobody mistakes it for a bug.
    const older: Hlc = { physical: 1_000, logical: 0, deviceId: "AAAA" };
    const newer: Hlc = { physical: 2_000, logical: 0, deviceId: "BBBB" };
    const plan = planFieldMerge({
      baseVersion: 1,
      currentVersion: 2, // stale path
      rowHlc: encodeHlc(newer), // a newer write already landed…
      fieldHlc: {},
      hasFieldHlc: false,
      incoming: older, // …so the older DISJOINT edit drops whole-row
      fields: ["start_date"],
    });
    expect(plan.applied).toEqual([]);
    expect(plan.conflicts).toEqual([
      { field: "start_date", winningHlc: encodeHlc(newer) },
    ]);
  });
});

/* -------------------------------------------------------------------------- *
 * (b) HLC clamp one-sidedness (sync-decision §6/§9)
 * -------------------------------------------------------------------------- */

const MAX_PHYSICAL = 9_999_999_999_999;

const clampHlcArb: fc.Arbitrary<Hlc> = fc.record({
  physical: fc.integer({ min: 0, max: MAX_PHYSICAL }),
  logical: fc.integer({ min: 0, max: 0xffff }),
  deviceId: fc.constantFrom("K7QX", "M2ZP", "AAAA"),
});

describe("(b) HLC clamp one-sidedness under random clocks", () => {
  it("PROPERTY: past-dated HLCs pass through verbatim; only future skew is capped; clamp is idempotent and never advances a clock", () => {
    fc.assert(
      fc.property(
        clampHlcArb,
        fc.integer({ min: 0, max: MAX_PHYSICAL }),
        (hlc, serverNow) => {
          const cap = Math.min(serverNow + MAX_FUTURE_SKEW_MS, MAX_PHYSICAL);
          const clamped = clampHlc(hlc, serverNow);

          if (hlc.physical <= cap) {
            // One-sidedness: legitimate offline captures (13 days old or 4
            // minutes "fast") are preserved EXACTLY — that is the whole
            // point of HLC LWW (§6).
            expect(clamped).toEqual(hlc);
          } else {
            expect(clamped).toEqual({ ...hlc, physical: cap });
          }
          // Never advances a clock (a clamp can only pull the future back).
          expect(clamped.physical).toBeLessThanOrEqual(hlc.physical);
          // Logical counter and device identity always survive.
          expect(clamped.logical).toBe(hlc.logical);
          expect(clamped.deviceId).toBe(hlc.deviceId);
          // Idempotent: clamping a clamped HLC changes nothing.
          expect(clampHlc(clamped, serverNow)).toEqual(clamped);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("PROPERTY: clamping never reorders two in-window captures (LWW winners are clamp-stable)", () => {
    fc.assert(
      fc.property(
        clampHlcArb,
        clampHlcArb,
        fc.integer({ min: 0, max: MAX_PHYSICAL - MAX_FUTURE_SKEW_MS }),
        (a, b, serverNow) => {
          fc.pre(
            a.physical <= serverNow + MAX_FUTURE_SKEW_MS &&
              b.physical <= serverNow + MAX_FUTURE_SKEW_MS,
          );
          expect(
            compareHlc(clampHlc(a, serverNow), clampHlc(b, serverNow)),
          ).toBe(compareHlc(a, b));
        },
      ),
      { numRuns: 500 },
    );
  });
});

/* -------------------------------------------------------------------------- *
 * (S) Attendance S-category union merge (sync-decision §6, 05 §4.4, 07 §5.5)
 * -------------------------------------------------------------------------- */

/** Small subject pool forces overlap between concurrent markers. */
const SUBJECT_POOL = ["S1", "S3", "S9", "S17", "S23"] as const;

interface SimSave {
  hlc: Hlc;
  entries: IncomingEntry[];
}

/** One device's register save: 1..N subjects, any statuses (incl. explicit
 *  `present` overrides), a device-distinct HLC (ties impossible — production
 *  devices never share an HLC; replays are answered by idempotency). */
function saveArb(index: number): fc.Arbitrary<SimSave> {
  return fc
    .record({
      physical: fc.integer({ min: 1, max: 9_999_999 }),
      logical: fc.integer({ min: 0, max: 0xffff }),
      picks: fc.uniqueArray(
        fc.record({
          subject: fc.constantFrom(...SUBJECT_POOL),
          status: fc.constantFrom(...ATTENDANCE_STATUSES),
          remarks: fc.option(fc.constantFrom("sick", "late bus", "family"), {
            nil: null,
          }),
        }),
        { minLength: 1, maxLength: SUBJECT_POOL.length, selector: (p) => p.subject },
      ),
    })
    .map(({ physical, logical, picks }) => ({
      hlc: { physical, logical, deviceId: `D${index}` },
      entries: picks.map((pick, i) => ({
        entryId: `dev${index}-e${i}`,
        subjectId: pick.subject,
        status: pick.status,
        remarks: pick.remarks,
        approvalStatus: null,
      })),
    }));
}

const sheetHistoryArb = fc.integer({ min: 2, max: 6 }).chain((deviceCount) =>
  fc.tuple(
    fc.tuple(...Array.from({ length: deviceCount }, (_, i) => saveArb(i))),
    permutationArb(deviceCount),
    permutationArb(deviceCount),
  ),
);

function foldSheet(
  saves: readonly SimSave[],
  order: readonly number[],
): Map<string, ExistingEntryState> {
  return order.reduce(
    (state, index) => {
      const save = saves[index] as SimSave;
      return applyEntryMerge(state, save.entries, encodeHlc(save.hlc));
    },
    new Map<string, ExistingEntryState>(),
  );
}

/** Convergence targets: everything except `id` — row identity is assigned by
 *  the FIRST arrival (the single server applies one real order and pull
 *  distributes the same ids to every device), exactly like `version` in the
 *  master suite it is legitimate arrival bookkeeping, while the CONTENT
 *  (status/remarks/approval/HLC per subject) must be order-independent. */
function sheetContent(
  state: ReadonlyMap<string, ExistingEntryState>,
): Map<string, Omit<ExistingEntryState, "id">> {
  return new Map(
    [...state.entries()].map(([subject, { id: _id, ...content }]) => [
      subject,
      content,
    ]),
  );
}

describe("(S) attendance sheet union merge (server merge core under generated histories)", () => {
  it("PROPERTY: two-device (and N-device) concurrent marking converges — any two apply orders yield identical sheet content", () => {
    fc.assert(
      fc.property(sheetHistoryArb, ([saves, orderX, orderY]) => {
        const finalX = foldSheet(saves, orderX);
        const finalY = foldSheet(saves, orderY);
        expect(sheetContent(finalX)).toEqual(sheetContent(finalY));
      }),
      { numRuns: 300 },
    );
  });

  it("PROPERTY: entry set = UNION of the devices' exception sets (no marking is ever lost)", () => {
    fc.assert(
      fc.property(sheetHistoryArb, ([saves, order]) => {
        const final = foldSheet(saves, order);
        const marked = new Set(
          saves.flatMap((save) => save.entries.map((entry) => entry.subjectId)),
        );
        expect(new Set(final.keys())).toEqual(marked);
      }),
      { numRuns: 300 },
    );
  });

  it("PROPERTY: per-subject LWW — the HLC-maximal writer's status wins, so a later explicit present override beats a stale absent", () => {
    fc.assert(
      fc.property(sheetHistoryArb, ([saves, order]) => {
        const final = foldSheet(saves, order);
        for (const subject of SUBJECT_POOL) {
          const writers = saves.filter((save) =>
            save.entries.some((entry) => entry.subjectId === subject),
          );
          if (writers.length === 0) {
            expect(final.has(subject)).toBe(false);
            continue;
          }
          const winner = writers.reduce((a, b) =>
            compareHlc(a.hlc, b.hlc) > 0 ? a : b,
          );
          const winningEntry = winner.entries.find(
            (entry) => entry.subjectId === subject,
          ) as IncomingEntry;
          expect(final.get(subject)).toMatchObject({
            status: winningEntry.status,
            remarks: winningEntry.remarks,
            hlc: encodeHlc(winner.hlc),
          });
        }
      }),
      { numRuns: 300 },
    );
  });

  it("PROPERTY: replaying the whole history after it applied is a no-op (equal HLCs lose by design)", () => {
    fc.assert(
      fc.property(sheetHistoryArb, ([saves, order]) => {
        const once = foldSheet(saves, order);
        const twice = order.reduce((state, index) => {
          const save = saves[index] as SimSave;
          return applyEntryMerge(state, save.entries, encodeHlc(save.hlc));
        }, once);
        expect(twice).toEqual(once);
      }),
      { numRuns: 200 },
    );
  });

  it("pins the 05 §4.4 walkthrough: 09:00 marks S3+S9 absent, 09:30 marks S3 leave + S17 late → one sheet, S3=leave, S9=absent, S17=late", () => {
    const nine: SimSave = {
      hlc: { physical: 9_000, logical: 0, deviceId: "TCHR" },
      entries: [
        { entryId: "t-1", subjectId: "S3", status: "absent", remarks: null, approvalStatus: null },
        { entryId: "t-2", subjectId: "S9", status: "absent", remarks: null, approvalStatus: null },
      ],
    };
    const nineThirty: SimSave = {
      hlc: { physical: 9_300, logical: 0, deviceId: "RCPT" },
      entries: [
        { entryId: "r-1", subjectId: "S3", status: "leave", remarks: null, approvalStatus: null },
        { entryId: "r-2", subjectId: "S17", status: "late", remarks: null, approvalStatus: null },
      ],
    };
    for (const order of [
      [nine, nineThirty],
      [nineThirty, nine],
    ]) {
      const final = foldSheet(order, [0, 1]);
      expect(final.get("S3")?.status).toBe("leave");
      expect(final.get("S9")?.status).toBe("absent");
      expect(final.get("S17")?.status).toBe("late");
      // The losing 09:00 'absent' is what the handler archives to
      // sync_conflicts — asserted at the decision level:
      const overlapping = planEntryMerge(
        applyEntryMerge(new Map(), nine.entries, encodeHlc(nine.hlc)),
        nineThirty.entries,
        encodeHlc(nineThirty.hlc),
      );
      const [updateDecision, insertDecision] = overlapping;
      expect(updateDecision?.kind).toBe("update");
      expect(
        updateDecision?.kind === "update" ? updateDecision.losing.status : undefined,
      ).toBe("absent");
      expect(insertDecision?.kind).toBe("insert");
    }
  });

  it("documents the correction rule: present overrides are WRITES, so the merged sheet still contains the subject (never a delete)", () => {
    const marked = applyEntryMerge(
      new Map(),
      [{ entryId: "e1", subjectId: "S3", status: "absent", remarks: null, approvalStatus: null }],
      encodeHlc({ physical: 1_000, logical: 0, deviceId: "AAAA" }),
    );
    const corrected = applyEntryMerge(
      marked,
      [{ entryId: "e2", subjectId: "S3", status: "present", remarks: null, approvalStatus: null }],
      encodeHlc({ physical: 2_000, logical: 0, deviceId: "AAAA" }),
    );
    expect(corrected.get("S3")).toMatchObject({ id: "e1", status: "present" });
    // …and a stale device pushing the old absent AFTERWARDS loses to it:
    const staleReplay = planEntryMerge(
      corrected,
      [{ entryId: "e3", subjectId: "S3", status: "absent", remarks: null, approvalStatus: null }],
      encodeHlc({ physical: 1_500, logical: 0, deviceId: "BBBB" }),
    );
    expect(staleReplay[0]).toMatchObject({ kind: "stale" });
  });
});

/* -------------------------------------------------------------------------- *
 * (S) Marks per-cell merge (sync-decision §6: "Marks: identical per-cell
 * merge keyed (test_session_id, student_id, subject_id)")
 * -------------------------------------------------------------------------- */

/** Small student pool forces cell overlap between concurrent devices. */
const STUDENT_POOL = ["M1", "M2", "M3", "M7", "M9"] as const;

interface SimMarksSave {
  hlc: Hlc;
  cells: IncomingCell[];
}

/** One device's grid save: 1..N students, marks 0..100 or absent (null). */
function marksSaveArb(index: number): fc.Arbitrary<SimMarksSave> {
  return fc
    .record({
      physical: fc.integer({ min: 1, max: 9_999_999 }),
      logical: fc.integer({ min: 0, max: 0xffff }),
      picks: fc.uniqueArray(
        fc.record({
          student: fc.constantFrom(...STUDENT_POOL),
          marks: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
        }),
        { minLength: 1, maxLength: STUDENT_POOL.length, selector: (p) => p.student },
      ),
    })
    .map(({ physical, logical, picks }) => ({
      hlc: { physical, logical, deviceId: `D${index}` },
      cells: picks.map((pick, i) => ({
        entryId: `dev${index}-c${i}`,
        studentId: pick.student,
        obtainedMarks: pick.marks,
        isAbsent: pick.marks === null,
        remarks: null,
      })),
    }));
}

const marksHistoryArb = fc.integer({ min: 2, max: 6 }).chain((deviceCount) =>
  fc.tuple(
    fc.tuple(...Array.from({ length: deviceCount }, (_, i) => marksSaveArb(i))),
    permutationArb(deviceCount),
    permutationArb(deviceCount),
  ),
);

function foldGrid(
  saves: readonly SimMarksSave[],
  order: readonly number[],
): Map<string, ExistingCellState> {
  return order.reduce(
    (state, index) => {
      const save = saves[index] as SimMarksSave;
      return applyCellMerge(state, save.cells, encodeHlc(save.hlc));
    },
    new Map<string, ExistingCellState>(),
  );
}

/** Convergence targets: everything except `id` — cell identity is assigned
 *  by the FIRST arrival (same reasoning as the attendance suite). */
function gridContent(
  state: ReadonlyMap<string, ExistingCellState>,
): Map<string, Omit<ExistingCellState, "id">> {
  return new Map(
    [...state.entries()].map(([student, { id: _id, ...content }]) => [
      student,
      content,
    ]),
  );
}

describe("(S) marks per-cell merge (server merge core under generated histories)", () => {
  it("PROPERTY: two-device (and N-device) concurrent entry converges — any two apply orders yield identical cell content", () => {
    fc.assert(
      fc.property(marksHistoryArb, ([saves, orderX, orderY]) => {
        const finalX = foldGrid(saves, orderX);
        const finalY = foldGrid(saves, orderY);
        expect(gridContent(finalX)).toEqual(gridContent(finalY));
      }),
      { numRuns: 300 },
    );
  });

  it("PROPERTY: cell set = UNION of the devices' cell sets; per cell the HLC-maximal writer wins (absent XOR marks preserved)", () => {
    fc.assert(
      fc.property(marksHistoryArb, ([saves, order]) => {
        const final = foldGrid(saves, order);
        for (const student of STUDENT_POOL) {
          const writers = saves.filter((save) =>
            save.cells.some((cell) => cell.studentId === student),
          );
          if (writers.length === 0) {
            expect(final.has(student)).toBe(false);
            continue;
          }
          const winner = writers.reduce((a, b) =>
            compareHlc(a.hlc, b.hlc) > 0 ? a : b,
          );
          const winningCell = winner.cells.find(
            (cell) => cell.studentId === student,
          ) as IncomingCell;
          const state = final.get(student);
          expect(state).toMatchObject({
            obtainedMarks: winningCell.obtainedMarks,
            isAbsent: winningCell.isAbsent,
            hlc: encodeHlc(winner.hlc),
          });
          // The DB CHECK invariant holds through every merge path.
          expect(state?.isAbsent).toBe(state?.obtainedMarks === null);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("PROPERTY: replaying the whole history after it applied is a no-op (equal HLCs lose by design)", () => {
    fc.assert(
      fc.property(marksHistoryArb, ([saves, order]) => {
        const once = foldGrid(saves, order);
        const twice = order.reduce((state, index) => {
          const save = saves[index] as SimMarksSave;
          return applyCellMerge(state, save.cells, encodeHlc(save.hlc));
        }, once);
        expect(twice).toEqual(once);
      }),
      { numRuns: 200 },
    );
  });

  it("pins the two-teacher walkthrough: different cells union; the same cell resolves to the later capture, never per sheet", () => {
    const teacherA: SimMarksSave = {
      hlc: { physical: 9_000, logical: 0, deviceId: "TCHA" },
      cells: [
        { entryId: "a-1", studentId: "M1", obtainedMarks: 80, isAbsent: false, remarks: null },
        { entryId: "a-2", studentId: "M2", obtainedMarks: null, isAbsent: true, remarks: null },
      ],
    };
    const teacherB: SimMarksSave = {
      hlc: { physical: 9_300, logical: 0, deviceId: "TCHB" },
      cells: [
        { entryId: "b-1", studentId: "M2", obtainedMarks: 55, isAbsent: false, remarks: null },
        { entryId: "b-2", studentId: "M3", obtainedMarks: 70, isAbsent: false, remarks: null },
      ],
    };
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const final = foldGrid([teacherA, teacherB], order);
      expect(final.get("M1")).toMatchObject({ obtainedMarks: 80 }); // A's cell survives
      expect(final.get("M2")).toMatchObject({ obtainedMarks: 55, isAbsent: false }); // later capture wins
      expect(final.get("M3")).toMatchObject({ obtainedMarks: 70 }); // B's cell survives
    }
  });
});

/* -------------------------------------------------------------------------- *
 * (c) Outbox mutationId gap-freedom under interleaved enqueues
 * -------------------------------------------------------------------------- */

interface EnqueueOp {
  /** Run in the same Promise.all group as adjacent parallel ops. */
  parallel: boolean;
  /** The optimistic mirror write throws → the whole enqueue tx aborts. */
  fail: boolean;
}

const opsArb = fc.array(
  fc.record({ parallel: fc.boolean(), fail: fc.boolean() }),
  { minLength: 1, maxLength: 8 },
);

describe("(c) outbox mutationId gap-freedom (fake-indexeddb)", () => {
  it("PROPERTY: interleaved and aborting enqueues yield exactly 1..N — gap-free, FIFO, HLC-monotone", async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const db = createTestDb();
        await seedRegisteredDevice(db);
        await seedSession(db);

        const enqueueOne = async (op: EnqueueOp): Promise<void> => {
          const id = newId();
          const promise = enqueueMutation(db, {
            type: MUTATION_TYPES.masterCreate,
            args: { table: "classes", id, data: { name: `Class ${id}` } },
            entityIds: [id],
            ...(op.fail
              ? {
                  optimistic: () => {
                    throw new Error("optimistic write failed");
                  },
                }
              : {}),
          });
          if (op.fail) {
            await expect(promise).rejects.toThrow("optimistic write failed");
          } else {
            await promise;
          }
        };

        // Consecutive `parallel` ops interleave inside one Promise.all;
        // others run sequentially — a generated mix of contention shapes.
        let index = 0;
        while (index < ops.length) {
          const op = ops[index] as EnqueueOp;
          if (!op.parallel) {
            await enqueueOne(op);
            index += 1;
            continue;
          }
          const group: EnqueueOp[] = [];
          while (index < ops.length && (ops[index] as EnqueueOp).parallel) {
            group.push(ops[index] as EnqueueOp);
            index += 1;
          }
          await Promise.all(group.map(enqueueOne));
        }

        const okCount = ops.filter((op) => !op.fail).length;
        const entries = await db.outbox.toArray(); // primary-key order
        // Gap-free 1..N: aborted transactions roll the IndexedDB key
        // generator back — the server FIFO watermark protocol depends on it.
        expect(entries.map((entry) => entry.mutationId)).toEqual(
          Array.from({ length: okCount }, (_, i) => i + 1),
        );
        // Capture order == HLC order per device (encoded HLCs sort
        // lexicographically): the persisted clock advance is atomic with
        // the outbox row.
        const hlcs = entries.map((entry) => entry.hlc);
        expect([...hlcs].sort()).toEqual(hlcs);
        expect(new Set(hlcs).size).toBe(hlcs.length);
        db.close();
      }),
      { numRuns: 25 },
    );
  });
});
