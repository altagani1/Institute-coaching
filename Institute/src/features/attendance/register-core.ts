import {
  isEnrollmentActiveOn,
  type AttendanceSheetType,
  type AttendanceStatus,
  type MarkSheetArgs,
  type MarkSheetEntryArg,
} from "@/lib/attendance";
import type { CivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import type { MirrorRow } from "@/offline/db";

/**
 * Pure register logic (no React, no Dexie) — roster derivation, the
 * tap-to-cycle state machine, and the exceptions-only payload builder that
 * turns "what the marker sees" into ONE `attendance.markSheet` mutation
 * (07 §5.2 exception-based flow). Unit-tested in register-core.test.ts.
 */

/** Narrow an untyped mirror-row column to a string (never coerce objects). */
export function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/* -------------------------------------------------------------------------- *
 * Roster derivation (mirror rows in, date-sensitive roster out)
 * -------------------------------------------------------------------------- */

export interface RosterMember {
  /** Student id (student registers) or teacher id (staff register). */
  subjectId: string;
  name: string;
  rollNo: string | null;
}

/** Natural roll-number order (`"2" < "10"`), name as tie-break. */
export function compareRoster(a: RosterMember, b: RosterMember): number {
  if (a.rollNo !== null && b.rollNo !== null && a.rollNo !== b.rollNo) {
    const an = Number(a.rollNo);
    const bn = Number(b.rollNo);
    if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
    return a.rollNo < b.rollNo ? -1 : 1;
  }
  if ((a.rollNo === null) !== (b.rollNo === null)) return a.rollNo === null ? 1 : -1;
  return a.name.localeCompare(b.name);
}

/**
 * The date-sensitive roster (07 §5.7): enrollments active on `date` joined
 * onto student names. A student enrolled on the 15th does not appear on the
 * 10th's register; a withdrawal ends presence from `ended_on + 1`.
 */
export function deriveRoster(
  enrollments: readonly MirrorRow[],
  studentsById: ReadonlyMap<string, MirrorRow>,
  date: CivilDate,
): RosterMember[] {
  const roster: RosterMember[] = [];
  const seen = new Set<string>();
  for (const enrollment of enrollments) {
    const studentId = enrollment["student_id"];
    if (typeof studentId !== "string" || seen.has(studentId)) continue;
    if (
      !isEnrollmentActiveOn(
        {
          status: textOf(enrollment["status"]),
          enrolled_on: textOf(enrollment["enrolled_on"]),
          ended_on:
            typeof enrollment["ended_on"] === "string"
              ? enrollment["ended_on"]
              : null,
        },
        date,
      )
    ) {
      continue;
    }
    const student = studentsById.get(studentId);
    if (student === undefined || student["deleted_at"] != null) continue;
    seen.add(studentId);
    roster.push({
      subjectId: studentId,
      name: textOf(student["full_name"], "Unknown"),
      rollNo:
        typeof enrollment["roll_no"] === "string" ? enrollment["roll_no"] : null,
    });
  }
  return roster.sort(compareRoster);
}

/* -------------------------------------------------------------------------- *
 * Register state (default-present overlay + tap-to-cycle)
 * -------------------------------------------------------------------------- */

/** What the mirror currently records for one subject on this sheet. */
export interface RecordedEntry {
  entryId: string;
  status: AttendanceStatus;
  remarks: string | null;
  approvalStatus: string | null;
}

/** Index mirror entry rows by their subject (student or teacher). */
export function recordedBySubject(
  entries: readonly MirrorRow[],
): Map<string, RecordedEntry> {
  const map = new Map<string, RecordedEntry>();
  for (const row of entries) {
    const subjectId = (row["student_id"] ?? row["teacher_id"]) as string | null;
    if (subjectId === null || typeof subjectId !== "string") continue;
    map.set(subjectId, {
      entryId: row.id,
      status: row["status"] as AttendanceStatus,
      remarks: (row["remarks"] ?? null) as string | null,
      approvalStatus: (row["approval_status"] ?? null) as string | null,
    });
  }
  return map;
}

/** Everyone is PRESENT unless an override or a recorded exception says else. */
export function effectiveStatus(
  subjectId: string,
  recorded: ReadonlyMap<string, RecordedEntry>,
  overrides: ReadonlyMap<string, AttendanceStatus>,
): AttendanceStatus {
  return overrides.get(subjectId) ?? recorded.get(subjectId)?.status ?? "present";
}

/** Tap cycle: present → absent → late → leave → present (07 §5.2 UI rule;
 *  `half_day` sits in the row's overflow menu, and cycles back to present). */
export function cycleStatus(current: AttendanceStatus): AttendanceStatus {
  switch (current) {
    case "present":
      return "absent";
    case "absent":
      return "late";
    case "late":
      return "leave";
    case "leave":
      return "present";
    case "half_day":
      return "present";
  }
}

/** True when the marker changed anything vs the recorded overlay. */
export function hasRegisterChanges(
  roster: readonly RosterMember[],
  recorded: ReadonlyMap<string, RecordedEntry>,
  overrides: ReadonlyMap<string, AttendanceStatus>,
): boolean {
  return roster.some((member) => {
    const override = overrides.get(member.subjectId);
    if (override === undefined) return false;
    const current = recorded.get(member.subjectId)?.status ?? "present";
    return override !== current;
  });
}

export type StatusCounts = Record<AttendanceStatus, number>;

export function countStatuses(
  roster: readonly RosterMember[],
  recorded: ReadonlyMap<string, RecordedEntry>,
  overrides: ReadonlyMap<string, AttendanceStatus>,
): StatusCounts {
  const counts: StatusCounts = {
    present: 0,
    absent: 0,
    late: 0,
    leave: 0,
    half_day: 0,
  };
  for (const member of roster) {
    counts[effectiveStatus(member.subjectId, recorded, overrides)] += 1;
  }
  return counts;
}

/* -------------------------------------------------------------------------- *
 * Payload builder — exceptions only + explicit present overrides (§6 S)
 * -------------------------------------------------------------------------- */

export interface BuildMarkSheetInput {
  sheetType: AttendanceSheetType;
  /** Existing (mirror) sheet id; a fresh UUIDv7 is minted when absent. */
  sheetId?: string | undefined;
  /** Required for student sheets, absent for teacher sheets. */
  classId?: string | undefined;
  sectionId?: string | undefined;
  batchId?: string | undefined;
  date: CivilDate;
  roster: readonly RosterMember[];
  /** Mirror entries for this sheet (canonical + optimistic). */
  recorded: ReadonlyMap<string, RecordedEntry>;
  /** UI status overrides (only touched subjects appear here). */
  overrides: ReadonlyMap<string, AttendanceStatus>;
  /** UI remark edits (subject id → remark). */
  remarks?: ReadonlyMap<string, string | null> | undefined;
  /** Id seam for tests. */
  mintId?: (() => string) | undefined;
}

/**
 * One save = one mutation (07 §5.2):
 * - every roster member whose effective status is an EXCEPTION gets an entry
 *   (reusing the recorded entry id so the per-subject uq maps 1:1);
 * - every subject with a recorded exception now back at present gets an
 *   explicit `status='present'` OVERRIDE entry (never a delete — it must
 *   replicate and win LWW, sync §6);
 * - untouched present members produce nothing (exception-based storage);
 * - recorded entries for subjects OUTSIDE today's roster are never emitted —
 *   the union merge leaves them alone (another device may know better).
 */
export function buildMarkSheetArgs(input: BuildMarkSheetInput): MarkSheetArgs {
  const mintId = input.mintId ?? newId;
  const entries: MarkSheetEntryArg[] = [];
  const subjectRef = (id: string) =>
    input.sheetType === "student" ? { studentId: id } : { teacherId: id };

  for (const member of input.roster) {
    const status = effectiveStatus(member.subjectId, input.recorded, input.overrides);
    const prior = input.recorded.get(member.subjectId);
    const remark =
      input.remarks?.get(member.subjectId) ?? prior?.remarks ?? null;

    if (status !== "present") {
      entries.push({
        entryId: prior?.entryId ?? mintId(),
        ...subjectRef(member.subjectId),
        status,
        remarks: remark,
      });
    } else if (prior !== undefined && prior.status !== "present") {
      entries.push({
        entryId: prior.entryId,
        ...subjectRef(member.subjectId),
        status: "present",
        remarks: null,
      });
    }
  }

  return {
    sheetType: input.sheetType,
    sheetId: input.sheetId ?? mintId(),
    ...(input.sheetType === "student"
      ? {
          classId: input.classId,
          sectionId: input.sectionId,
          batchId: input.batchId,
        }
      : {}),
    date: input.date,
    entries,
  };
}

/**
 * "Copy yesterday's exceptions" (07 §5.2 bulk bar): yesterday's recorded
 * exceptions become today's overrides for subjects still on today's roster.
 */
export function copyExceptionOverrides(
  roster: readonly RosterMember[],
  yesterday: ReadonlyMap<string, RecordedEntry>,
): Map<string, AttendanceStatus> {
  const overrides = new Map<string, AttendanceStatus>();
  for (const member of roster) {
    const prior = yesterday.get(member.subjectId);
    if (prior !== undefined && prior.status !== "present") {
      overrides.set(member.subjectId, prior.status);
    }
  }
  return overrides;
}
