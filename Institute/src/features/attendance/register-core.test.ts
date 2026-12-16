import { describe, expect, it } from "vitest";

import type { MirrorRow } from "@/offline/db";
import {
  buildMarkSheetArgs,
  compareRoster,
  copyExceptionOverrides,
  countStatuses,
  cycleStatus,
  deriveRoster,
  effectiveStatus,
  hasRegisterChanges,
  recordedBySubject,
  type RecordedEntry,
  type RosterMember,
} from "@/features/attendance/register-core";
import { asCivilDate } from "@/lib/dates";

const DATE = asCivilDate("2026-07-26");

function enrollment(overrides: Partial<MirrorRow>): MirrorRow {
  return {
    id: `enr-${String(overrides["student_id"])}`,
    student_id: "s1",
    class_id: "c1",
    section_id: "sec1",
    batch_id: "b1",
    roll_no: null,
    status: "active",
    enrolled_on: "2026-04-01",
    ended_on: null,
    ...overrides,
  };
}

function student(id: string, name: string): [string, MirrorRow] {
  return [id, { id, full_name: name }];
}

const roster: RosterMember[] = [
  { subjectId: "s1", name: "Ayesha", rollNo: "1" },
  { subjectId: "s2", name: "Bilal", rollNo: "2" },
  { subjectId: "s3", name: "Danish", rollNo: "10" },
];

function recorded(entries: [string, RecordedEntry][]): Map<string, RecordedEntry> {
  return new Map(entries);
}

/* -------------------------------------------------------------------------- *
 * Roster derivation
 * -------------------------------------------------------------------------- */

describe("deriveRoster", () => {
  it("includes only enrollments active on the date, joined to live students", () => {
    const enrollments = [
      enrollment({ student_id: "s1", roll_no: "2" }),
      enrollment({ student_id: "s2", roll_no: "10", enrolled_on: "2026-07-27" }), // future
      enrollment({
        student_id: "s3",
        roll_no: "1",
        status: "withdrawn",
        ended_on: "2026-07-20", // ended before the date
      }),
      enrollment({ student_id: "s4", roll_no: "3" }), // student missing from mirror
      enrollment({ student_id: "s5", roll_no: "11" }),
    ];
    const students = new Map([
      student("s1", "Ayesha"),
      student("s2", "Bilal"),
      student("s3", "Danish"),
      student("s5", "Zara"),
    ]);
    const result = deriveRoster(enrollments, students, DATE);
    expect(result.map((m) => m.subjectId)).toEqual(["s1", "s5"]);
  });

  it("sorts by numeric roll order with name tie-breaks ('2' before '10')", () => {
    const members: RosterMember[] = [
      { subjectId: "a", name: "Zara", rollNo: "10" },
      { subjectId: "b", name: "Ali", rollNo: "2" },
      { subjectId: "c", name: "Sara", rollNo: null },
      { subjectId: "d", name: "Ahmed", rollNo: null },
    ];
    expect([...members].sort(compareRoster).map((m) => m.subjectId)).toEqual([
      "b",
      "a",
      "d",
      "c",
    ]);
  });

  it("dedupes double enrollments for the same student", () => {
    const enrollments = [
      enrollment({ student_id: "s1", roll_no: "1" }),
      enrollment({ id: "enr-dup", student_id: "s1", roll_no: "9" }),
    ];
    const result = deriveRoster(enrollments, new Map([student("s1", "Ayesha")]), DATE);
    expect(result).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- *
 * Register state machine
 * -------------------------------------------------------------------------- */

describe("register state", () => {
  it("cycles present→absent→late→leave→present; half_day returns to present", () => {
    expect(cycleStatus("present")).toBe("absent");
    expect(cycleStatus("absent")).toBe("late");
    expect(cycleStatus("late")).toBe("leave");
    expect(cycleStatus("leave")).toBe("present");
    expect(cycleStatus("half_day")).toBe("present");
  });

  it("effective status = override > recorded > default-present", () => {
    const rec = recorded([
      ["s1", { entryId: "e1", status: "absent", remarks: null, approvalStatus: null }],
    ]);
    const overrides = new Map([["s1", "late" as const]]);
    expect(effectiveStatus("s1", rec, overrides)).toBe("late");
    expect(effectiveStatus("s1", rec, new Map())).toBe("absent");
    expect(effectiveStatus("s2", rec, new Map())).toBe("present");
  });

  it("dirty only when an override differs from the recorded overlay", () => {
    const rec = recorded([
      ["s1", { entryId: "e1", status: "absent", remarks: null, approvalStatus: null }],
    ]);
    expect(hasRegisterChanges(roster, rec, new Map([["s1", "absent" as const]]))).toBe(false);
    expect(hasRegisterChanges(roster, rec, new Map([["s1", "present" as const]]))).toBe(true);
    expect(hasRegisterChanges(roster, rec, new Map())).toBe(false);
  });

  it("counts statuses over the whole roster (default present)", () => {
    const rec = recorded([
      ["s1", { entryId: "e1", status: "absent", remarks: null, approvalStatus: null }],
    ]);
    expect(countStatuses(roster, rec, new Map([["s2", "late" as const]]))).toEqual({
      present: 1,
      absent: 1,
      late: 1,
      leave: 0,
      half_day: 0,
    });
  });
});

/* -------------------------------------------------------------------------- *
 * Payload builder — exceptions only + explicit present overrides
 * -------------------------------------------------------------------------- */

describe("buildMarkSheetArgs", () => {
  let seq = 0;
  const mintId = () => `minted-${++seq}`;

  it("emits exceptions only; untouched present students produce nothing", () => {
    const args = buildMarkSheetArgs({
      sheetType: "student",
      classId: "c1",
      sectionId: "sec1",
      batchId: "b1",
      date: DATE,
      roster,
      recorded: new Map(),
      overrides: new Map([
        ["s1", "absent"],
        ["s2", "present"], // explicitly tapped present, never recorded → nothing
      ]),
      mintId,
    });
    expect(args.entries).toHaveLength(1);
    expect(args.entries[0]).toMatchObject({ studentId: "s1", status: "absent" });
    expect(args.sheetId).toMatch(/^minted-/); // fresh sheet id minted
  });

  it("reverting a recorded exception emits an explicit present OVERRIDE reusing the entry id (never a delete)", () => {
    const rec = recorded([
      ["s1", { entryId: "e1", status: "absent", remarks: "sick", approvalStatus: null }],
    ]);
    const args = buildMarkSheetArgs({
      sheetType: "student",
      sheetId: "sheet-1",
      classId: "c1",
      sectionId: "sec1",
      batchId: "b1",
      date: DATE,
      roster,
      recorded: rec,
      overrides: new Map([["s1", "present"]]),
      mintId,
    });
    expect(args.sheetId).toBe("sheet-1"); // saving again EDITS the same sheet
    expect(args.entries).toEqual([
      { entryId: "e1", studentId: "s1", status: "present", remarks: null },
    ]);
  });

  it("re-marking a recorded exception reuses its entry id (per-subject uq maps 1:1)", () => {
    const rec = recorded([
      ["s1", { entryId: "e1", status: "absent", remarks: null, approvalStatus: null }],
    ]);
    const args = buildMarkSheetArgs({
      sheetType: "student",
      sheetId: "sheet-1",
      classId: "c1",
      sectionId: "sec1",
      batchId: "b1",
      date: DATE,
      roster,
      recorded: rec,
      overrides: new Map([["s1", "late"]]),
      mintId,
    });
    expect(args.entries).toEqual([
      { entryId: "e1", studentId: "s1", status: "late", remarks: null },
    ]);
  });

  it("never emits entries for subjects outside today's roster (union merge leaves them alone)", () => {
    const rec = recorded([
      ["ghost", { entryId: "e9", status: "absent", remarks: null, approvalStatus: null }],
    ]);
    const args = buildMarkSheetArgs({
      sheetType: "student",
      sheetId: "sheet-1",
      classId: "c1",
      sectionId: "sec1",
      batchId: "b1",
      date: DATE,
      roster,
      recorded: rec,
      overrides: new Map(),
      mintId,
    });
    expect(args.entries).toEqual([]);
  });

  it("teacher sheets carry teacherId refs and no triple", () => {
    const args = buildMarkSheetArgs({
      sheetType: "teacher",
      date: DATE,
      roster: [{ subjectId: "t1", name: "Sir Ahmed", rollNo: null }],
      recorded: new Map(),
      overrides: new Map([["t1", "leave"]]),
      mintId,
    });
    expect(args.classId).toBeUndefined();
    expect(args.entries[0]).toMatchObject({ teacherId: "t1", status: "leave" });
  });

  it("carries remark edits and preserves recorded remarks on re-marks", () => {
    const rec = recorded([
      ["s1", { entryId: "e1", status: "late", remarks: "Arrived 09:20", approvalStatus: null }],
    ]);
    const args = buildMarkSheetArgs({
      sheetType: "student",
      sheetId: "sheet-1",
      classId: "c1",
      sectionId: "sec1",
      batchId: "b1",
      date: DATE,
      roster,
      recorded: rec,
      overrides: new Map([
        ["s1", "absent"],
        ["s2", "absent"],
      ]),
      remarks: new Map([["s2", "Family emergency"]]),
      mintId,
    });
    const byStudent = new Map(args.entries.map((entry) => [entry.studentId, entry]));
    expect(byStudent.get("s1")?.remarks).toBe("Arrived 09:20");
    expect(byStudent.get("s2")?.remarks).toBe("Family emergency");
  });
});

/* -------------------------------------------------------------------------- *
 * Bulk helpers
 * -------------------------------------------------------------------------- */

describe("bulk helpers", () => {
  it("copyExceptionOverrides copies only exceptions, only for today's roster", () => {
    const yesterday = recorded([
      ["s1", { entryId: "y1", status: "absent", remarks: null, approvalStatus: null }],
      ["s2", { entryId: "y2", status: "present", remarks: null, approvalStatus: null }],
      ["gone", { entryId: "y3", status: "late", remarks: null, approvalStatus: null }],
    ]);
    const overrides = copyExceptionOverrides(roster, yesterday);
    expect([...overrides.entries()]).toEqual([["s1", "absent"]]);
  });

  it("recordedBySubject indexes student and teacher entries alike", () => {
    const map = recordedBySubject([
      {
        id: "e1",
        student_id: "s1",
        teacher_id: null,
        status: "absent",
        remarks: null,
        approval_status: null,
      },
      {
        id: "e2",
        student_id: null,
        teacher_id: "t1",
        status: "leave",
        remarks: null,
        approval_status: "pending",
      },
    ]);
    expect(map.get("s1")).toMatchObject({ entryId: "e1", status: "absent" });
    expect(map.get("t1")).toMatchObject({
      entryId: "e2",
      status: "leave",
      approvalStatus: "pending",
    });
  });
});
