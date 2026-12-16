import { newId } from "@/lib/ids";
import {
  isStudentEnrolledInSubject,
  validateCellBounds,
  type EnterMarksArgs,
  type MarkCellArg,
} from "@/lib/marks";
import type { MirrorRow } from "@/offline/db";

/**
 * Pure grid logic for the marks-entry screen (08 §6.3) — separated from the
 * components so roster derivation, dirty-cell collection and the
 * one-mutation-per-save batching are unit-testable without Dexie or React.
 */

/* -------------------------------------------------------------------------- *
 * Test identity (from the mirror `tests` row)
 * -------------------------------------------------------------------------- */

export interface GridTest {
  id: string;
  testSessionId: string;
  subjectId: string;
  classId: string;
  sectionId: string | null;
  batchId: string;
  testDate: string;
  totalMarks: number;
  passingMarks: number | null;
}

export function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Parse a mirror `tests` row into the typed grid identity (null = unusable). */
export function gridTestFromMirror(row: MirrorRow | undefined): GridTest | null {
  if (row === undefined || row["deleted_at"] != null) return null;
  const sessionId = textOf(row["test_session_id"]);
  const subjectId = textOf(row["subject_id"]);
  const classId = textOf(row["class_id"]);
  const batchId = textOf(row["batch_id"]);
  if (sessionId === "" || subjectId === "" || classId === "" || batchId === "") {
    return null;
  }
  return {
    id: row.id,
    testSessionId: sessionId,
    subjectId,
    classId,
    sectionId: typeof row["section_id"] === "string" ? row["section_id"] : null,
    batchId,
    testDate: textOf(row["test_date"]),
    totalMarks: numOf(row["total_marks"], 0),
    passingMarks:
      typeof row["passing_marks"] === "number" ? row["passing_marks"] : null,
  };
}

/* -------------------------------------------------------------------------- *
 * Roster (enrolled students of the test's group, elective-filtered)
 * -------------------------------------------------------------------------- */

export interface MarksRosterRow {
  studentId: string;
  name: string;
  rollNo: string | null;
  sectionId: string | null;
}

/**
 * Derive the grid roster from mirror rows: active enrollments of the test's
 * (class[, section], batch), elective-filtered by `student_subjects`
 * (lib/marks rule — no choice rows = takes all subjects), sorted by roll
 * number (numeric when possible) then name.
 */
export function deriveMarksRoster(input: {
  test: GridTest;
  enrollments: readonly MirrorRow[];
  studentsById: ReadonlyMap<string, MirrorRow>;
  /** enrollment id → live chosen subject ids. */
  chosenByEnrollment: ReadonlyMap<string, ReadonlySet<string>>;
}): MarksRosterRow[] {
  const rows: MarksRosterRow[] = [];
  const seen = new Set<string>();
  for (const enrollment of input.enrollments) {
    if (enrollment["deleted_at"] != null) continue;
    if (enrollment["status"] !== "active") continue;
    if (enrollment["class_id"] !== input.test.classId) continue;
    if (enrollment["batch_id"] !== input.test.batchId) continue;
    if (
      input.test.sectionId !== null &&
      enrollment["section_id"] !== input.test.sectionId
    ) {
      continue;
    }
    const studentId = textOf(enrollment["student_id"]);
    if (studentId === "" || seen.has(studentId)) continue;
    if (
      !isStudentEnrolledInSubject(
        input.chosenByEnrollment.get(enrollment.id),
        input.test.subjectId,
      )
    ) {
      continue;
    }
    const student = input.studentsById.get(studentId);
    if (student === undefined || student["deleted_at"] != null) continue;
    seen.add(studentId);
    rows.push({
      studentId,
      name: textOf(student["full_name"], "Unknown"),
      rollNo:
        typeof enrollment["roll_no"] === "string" ? enrollment["roll_no"] : null,
      sectionId:
        typeof enrollment["section_id"] === "string"
          ? enrollment["section_id"]
          : null,
    });
  }
  return rows.sort((a, b) => {
    const rollA = a.rollNo === null ? Number.POSITIVE_INFINITY : Number(a.rollNo);
    const rollB = b.rollNo === null ? Number.POSITIVE_INFINITY : Number(b.rollNo);
    if (Number.isFinite(rollA) || Number.isFinite(rollB)) {
      if (rollA !== rollB) return rollA - rollB;
    }
    return a.name.localeCompare(b.name);
  });
}

/* -------------------------------------------------------------------------- *
 * Cells: recorded (mirror) + drafts (local edits) → dirty batch
 * -------------------------------------------------------------------------- */

/** One recorded cell from the `mark_entries` mirror. */
export interface RecordedCell {
  entryId: string;
  obtainedMarks: number | null;
  isAbsent: boolean;
  remarks: string | null;
  pending: boolean;
}

/** Key recorded cells by student for the grid (natural key per student). */
export function recordedByStudent(
  entries: readonly MirrorRow[],
  subjectId: string,
): Map<string, RecordedCell> {
  const map = new Map<string, RecordedCell>();
  for (const row of entries) {
    if (row["subject_id"] !== subjectId) continue;
    const studentId = textOf(row["student_id"]);
    if (studentId === "") continue;
    map.set(studentId, {
      entryId: row.id,
      obtainedMarks:
        typeof row["obtained_marks"] === "number" ? row["obtained_marks"] : null,
      isAbsent: row["is_absent"] === true,
      remarks: typeof row["remarks"] === "string" ? row["remarks"] : null,
      pending: row._pending === true,
    });
  }
  return map;
}

/** A local, unsaved cell edit. `obtainedMarks === null` ⇔ absent. */
export interface DraftCell {
  obtainedMarks: number | null;
  isAbsent: boolean;
}

/** Effective state of a student's cell after overlaying the draft. */
export function effectiveCell(
  recorded: RecordedCell | undefined,
  draft: DraftCell | undefined,
): DraftCell | undefined {
  if (draft !== undefined) return draft;
  if (recorded === undefined) return undefined;
  return { obtainedMarks: recorded.obtainedMarks, isAbsent: recorded.isAbsent };
}

/** True when the draft changes what is recorded (empty draft ≠ empty cell). */
export function draftDiffers(
  recorded: RecordedCell | undefined,
  draft: DraftCell,
): boolean {
  if (recorded === undefined) return true;
  return (
    recorded.obtainedMarks !== draft.obtainedMarks ||
    recorded.isAbsent !== draft.isAbsent
  );
}

/**
 * Parse the marks input box. `''` clears the draft; `'a'`/`'abs'` marks
 * absent (keyboard-first affordance); digits parse bounded to the test's
 * total.
 */
export type MarkInputParse =
  | { kind: "empty" }
  | { kind: "absent" }
  | { kind: "marks"; value: number }
  | { kind: "invalid"; message: string };

export function parseMarkInput(raw: string, totalMarks: number): MarkInputParse {
  const text = raw.trim().toLowerCase();
  if (text === "") return { kind: "empty" };
  if (text === "a" || text === "ab" || text === "abs") return { kind: "absent" };
  if (!/^\d{1,4}$/.test(text)) {
    return { kind: "invalid", message: "Enter whole marks or 'a' for absent." };
  }
  const value = Number(text);
  const bounds = validateCellBounds(value, totalMarks);
  if (!bounds.ok) return { kind: "invalid", message: bounds.message };
  return { kind: "marks", value };
}

/**
 * Collect the dirty cells and batch them into ONE `marks.enterMarks`
 * mutation's args (08 §6.3: "ONE batched mutation per save action").
 * Returns `null` when nothing differs. Existing cells keep their entry ids;
 * new cells mint UUIDv7s via `mintId` (injectable for tests).
 */
export function buildEnterMarksArgs(input: {
  test: GridTest;
  roster: readonly MarksRosterRow[];
  recorded: ReadonlyMap<string, RecordedCell>;
  drafts: ReadonlyMap<string, DraftCell>;
  mintId?: () => string;
}): EnterMarksArgs | null {
  const mint = input.mintId ?? newId;
  const rosterIds = new Set(input.roster.map((row) => row.studentId));
  const cells: MarkCellArg[] = [];
  for (const [studentId, draft] of input.drafts) {
    if (!rosterIds.has(studentId)) continue;
    const recorded = input.recorded.get(studentId);
    if (!draftDiffers(recorded, draft)) continue;
    cells.push({
      entryId: recorded?.entryId ?? mint(),
      studentId,
      obtainedMarks: draft.obtainedMarks,
      isAbsent: draft.isAbsent,
      remarks: recorded?.remarks ?? null,
    });
  }
  if (cells.length === 0) return null;
  return {
    testId: input.test.id,
    testSessionId: input.test.testSessionId,
    subjectId: input.test.subjectId,
    classId: input.test.classId,
    sectionId: input.test.sectionId,
    batchId: input.test.batchId,
    entries: cells,
  };
}

/** Header progress: entered cells (recorded or drafted) over the roster. */
export function entryProgress(
  roster: readonly MarksRosterRow[],
  recorded: ReadonlyMap<string, RecordedCell>,
  drafts: ReadonlyMap<string, DraftCell>,
): { entered: number; total: number } {
  let entered = 0;
  for (const row of roster) {
    if (effectiveCell(recorded.get(row.studentId), drafts.get(row.studentId)) !== undefined) {
      entered += 1;
    }
  }
  return { entered, total: roster.length };
}
