import { z } from "zod";

import { compareHlc, decodeHlc } from "@/lib/hlc";
import {
  mutationType,
  UuidSchema,
  type MutationType,
} from "@/lib/sync-protocol";

/**
 * Marks domain core (08 §6, sync spec §6 S-category) — the ISOMORPHIC half of
 * `marks.enterMarks`, structured exactly like `src/lib/attendance.ts` (both
 * sides of the boundary need it; ADR-1 allows features→lib and server→lib):
 *
 * - the client enqueuer (`src/features/marks/mutations.offline.ts`) validates
 *   args and the grid pre-validates cells with {@link validateCellBounds};
 * - the server rebase handler
 *   (`src/server/services/sync/handlers/marks.enter-marks.ts`) re-parses the
 *   SAME schema (ADR-9: one schema, two parses) and re-runs the same rules
 *   authoritatively;
 * - {@link planCellMerge}/{@link applyCellMerge} are the pure S-category
 *   per-CELL merge (sync-decision §6: "Marks: identical per-cell merge keyed
 *   `(test_session_id, student_id, subject_id)`"), exercised by the property
 *   suite in `src/offline/merge.property.test.ts`;
 * - the grading helpers ({@link percentBp}, {@link resolveGradeBand},
 *   {@link rankStandardCompetition}) are pure so publish-time snapshots and
 *   the teacher's in-grid preview cannot disagree (08 §6.4).
 *
 * ## Whole-integer marks (binding, 08 §6.2)
 *
 * Marks are whole `smallint` — no NUMERIC/Decimal anywhere (the paisa
 * discipline, ADR-7): lossless JS ↔ IndexedDB ↔ JSON round-trips and exact
 * sums. Percentages are basis points (`percent_bp`), rounded HALF-UP at
 * derivation.
 *
 * ## Absent semantics (binding, 08 §6.3 + CHK chk_mark_entries_absent)
 *
 * `is_absent = (obtained_marks IS NULL)` — exactly one of the two states per
 * cell. Absent counts 0 obtained against full max in session aggregates and
 * ranks below all present students (per-subject rank NULL). Exemption is NOT
 * a per-entry state: a student not enrolled in the subject gets no entry and
 * is excluded from both sides of the aggregate (see
 * {@link isStudentEnrolledInSubject}).
 */

/* -------------------------------------------------------------------------- *
 * Mutation identity
 * -------------------------------------------------------------------------- */

/** The one semantic marks-entry op (03 §10.2: OB `marks.enterMarks`). */
export const ENTER_MARKS_MUTATION_TYPE: MutationType =
  mutationType("marks.enterMarks");

/** Current wire generation of `marks.enterMarks` args. */
export const ENTER_MARKS_OP_SCHEMA = 1;

/* -------------------------------------------------------------------------- *
 * Wire args (opSchema 1)
 * -------------------------------------------------------------------------- */

/** Ceiling for one save (a section grid is ≤ ~100 students in practice). */
export const ENTER_MARKS_MAX_CELLS = 500;

export const MarkCellArgSchema = z
  .object({
    /** Client-minted UUIDv7, or the EXISTING entry id when correcting. */
    entryId: UuidSchema,
    studentId: UuidSchema,
    /** Whole marks; `null` exactly when absent (CHK chk_mark_entries_absent). */
    obtainedMarks: z.int().min(0).max(32_000).nullable(),
    isAbsent: z.boolean(),
    remarks: z.string().trim().max(500).nullish(),
  })
  .refine((cell) => cell.isAbsent === (cell.obtainedMarks === null), {
    message:
      "isAbsent must equal (obtainedMarks === null) — chk_mark_entries_absent",
    path: ["isAbsent"],
  });
export type MarkCellArg = z.infer<typeof MarkCellArgSchema>;

/**
 * One save of the marks grid = one mutation: the test identity (its scope
 * quadruple denormalized for authz + parking) plus the DIRTY cells only.
 * Cells the payload does not mention are left untouched by the merge — that
 * is what makes the server-side per-cell union safe against two teachers (or
 * a teacher + admin) editing the same sheet offline.
 */
export const EnterMarksArgsSchema = z
  .object({
    testId: UuidSchema,
    /** Denormalized natural-key members (02 §14.6) — re-verified vs the test. */
    testSessionId: UuidSchema,
    subjectId: UuidSchema,
    classId: UuidSchema,
    /** `null` mirrors `tests.section_id IS NULL` (= all sections). */
    sectionId: UuidSchema.nullable(),
    batchId: UuidSchema,
    entries: z.array(MarkCellArgSchema).min(1).max(ENTER_MARKS_MAX_CELLS),
  })
  .superRefine((args, ctx) => {
    const students = args.entries.map((cell) => cell.studentId);
    if (new Set(students).size !== students.length) {
      ctx.addIssue({
        code: "custom",
        message:
          "At most one cell per student per save (uq_mark_entries natural key)",
        path: ["entries"],
      });
    }
    const ids = args.entries.map((cell) => cell.entryId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: "custom",
        message: "entryIds must be unique within one save",
        path: ["entries"],
      });
    }
  });
export type EnterMarksArgs = z.infer<typeof EnterMarksArgsSchema>;

/** Shape of the `effects` block an enterMarks ack carries (push §5). */
export interface EnterMarksEffects {
  /** Local `entryId` → canonical entry id (existing cells keep their ids). */
  entryIds: Record<string, string>;
  rowVersions: string[];
}

/* -------------------------------------------------------------------------- *
 * Cell validation (client UX + server law — MRK_MARKS_EXCEED_MAX)
 * -------------------------------------------------------------------------- */

export type CellBoundsResult =
  | { ok: true }
  | { ok: false; code: "MRK_MARKS_EXCEED_MAX"; message: string };

/** `0 ≤ obtained ≤ tests.total_marks` — cross-table, so service-validated. */
export function validateCellBounds(
  obtainedMarks: number | null,
  totalMarks: number,
): CellBoundsResult {
  if (obtainedMarks === null) return { ok: true };
  if (obtainedMarks < 0 || obtainedMarks > totalMarks) {
    return {
      ok: false,
      code: "MRK_MARKS_EXCEED_MAX",
      message: `Marks must be between 0 and ${totalMarks}.`,
    };
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- *
 * S-category per-cell merge (sync spec §6): union + per-cell HLC LWW
 * -------------------------------------------------------------------------- */

/** Server-side state of one existing cell, keyed by its student id. */
export interface ExistingCellState {
  id: string;
  obtainedMarks: number | null;
  isAbsent: boolean;
  remarks: string | null;
  /** Encoded per-cell LWW key (`mark_entries.hlc`, sync spec §6). */
  hlc: string;
}

/** One incoming cell normalized onto its student key. */
export interface IncomingCell {
  entryId: string;
  studentId: string;
  obtainedMarks: number | null;
  isAbsent: boolean;
  remarks: string | null;
}

export type CellMergeDecision =
  /** No existing cell for the student → union brings it in. */
  | { kind: "insert"; cell: IncomingCell }
  /** Incoming HLC is newer → overwrite; the OLD value is the archived loser. */
  | {
      kind: "update";
      id: string;
      cell: IncomingCell;
      losing: Pick<
        ExistingCellState,
        "obtainedMarks" | "isAbsent" | "remarks" | "hlc"
      >;
    }
  /** Incoming HLC is older → drop; the INCOMING value is the archived loser. */
  | { kind: "stale"; id: string; cell: IncomingCell; winningHlc: string }
  /** Equal HLC = the same write replayed (idempotency) — nothing to do. */
  | { kind: "noop"; id: string; cell: IncomingCell };

/**
 * The pure per-cell merge decision (sync-decision §6: "identical per-cell
 * merge keyed `(test_session_id, student_id, subject_id)`"): cells UNION per
 * student; overlapping students resolve by per-cell HLC LWW with the losing
 * value archived either way. Two devices editing DIFFERENT cells of the same
 * student set both land; the SAME cell resolves to the later capture — never
 * per sheet. Ties lose by design: an equal HLC can only be the same write
 * replayed, and `(deviceId, mutationId)` idempotency answers replays before
 * merge runs.
 */
export function planCellMerge(
  existing: ReadonlyMap<string, ExistingCellState>,
  incoming: readonly IncomingCell[],
  incomingHlc: string,
): CellMergeDecision[] {
  const incomingDecoded = decodeHlc(incomingHlc);
  return incoming.map((cell): CellMergeDecision => {
    const current = existing.get(cell.studentId);
    if (current === undefined) return { kind: "insert", cell };
    const cmp = compareHlc(incomingDecoded, decodeHlc(current.hlc));
    if (cmp > 0) {
      return {
        kind: "update",
        id: current.id,
        cell,
        losing: {
          obtainedMarks: current.obtainedMarks,
          isAbsent: current.isAbsent,
          remarks: current.remarks,
          hlc: current.hlc,
        },
      };
    }
    if (cmp < 0) {
      return { kind: "stale", id: current.id, cell, winningHlc: current.hlc };
    }
    return { kind: "noop", id: current.id, cell };
  });
}

/**
 * Fold one save into a cell-state map — the EXACT reduction the rebase
 * handler performs after {@link planCellMerge} (used by the property suite to
 * prove cell-level convergence without a database). Returns a new map; the
 * input is not mutated.
 */
export function applyCellMerge(
  state: ReadonlyMap<string, ExistingCellState>,
  incoming: readonly IncomingCell[],
  incomingHlc: string,
): Map<string, ExistingCellState> {
  const next = new Map(state);
  for (const decision of planCellMerge(state, incoming, incomingHlc)) {
    if (decision.kind === "insert") {
      next.set(decision.cell.studentId, {
        id: decision.cell.entryId,
        obtainedMarks: decision.cell.obtainedMarks,
        isAbsent: decision.cell.isAbsent,
        remarks: decision.cell.remarks,
        hlc: incomingHlc,
      });
    } else if (decision.kind === "update") {
      next.set(decision.cell.studentId, {
        id: decision.id, // existing cells keep their identity (uq per student)
        obtainedMarks: decision.cell.obtainedMarks,
        isAbsent: decision.cell.isAbsent,
        remarks: decision.cell.remarks,
        hlc: incomingHlc,
      });
    }
    // stale / noop: state unchanged
  }
  return next;
}

/* -------------------------------------------------------------------------- *
 * Subject enrollment (exemption rule, 08 §6.3 / 02 §4.5)
 * -------------------------------------------------------------------------- */

/**
 * Elective rule shared by the grid roster (client) and publish (server): an
 * enrollment with NO live `student_subjects` rows takes ALL subjects (the
 * common "no electives configured" default); once any choice rows exist they
 * are the exhaustive subject set. Deterministic on both sides so the grid's
 * roster and the publish completeness check can never disagree.
 */
export function isStudentEnrolledInSubject(
  chosenSubjectIds: ReadonlySet<string> | undefined,
  subjectId: string,
): boolean {
  if (chosenSubjectIds === undefined || chosenSubjectIds.size === 0) {
    return true;
  }
  return chosenSubjectIds.has(subjectId);
}

/* -------------------------------------------------------------------------- *
 * Grading (basis points, HALF-UP) + bands
 * -------------------------------------------------------------------------- */

/**
 * `obtained / max` in basis points (0..10000), rounded HALF-UP (08 §6.2).
 * Integer-only arithmetic: `round(n/d) = floor((2n + d) / 2d)` for n,d > 0.
 * Returns `null` when the denominator is 0 (no tests ⇒ no percentage).
 */
export function percentBp(obtained: number, max: number): number | null {
  if (!Number.isSafeInteger(obtained) || !Number.isSafeInteger(max)) {
    throw new RangeError("percentBp expects whole-integer marks");
  }
  if (max <= 0) return null;
  if (obtained < 0) throw new RangeError("obtained must be >= 0");
  return Math.floor((2 * obtained * 10_000 + max) / (2 * max));
}

/** One grading band in basis points (`grading_scheme_bands`, 02 §9.3). */
export interface GradeBand {
  minPercentBp: number;
  maxPercentBp: number;
  grade: string;
  remarks?: string | null;
}

/**
 * Resolve a percentage (bp) through a scheme's bands — inclusive on both
 * ends, so a 8000bp score lands in the band whose `min_percent_bp` is 8000
 * (bands are validated non-overlapping, {@link validateGradeBands}).
 */
export function resolveGradeBand(
  bands: readonly GradeBand[],
  valueBp: number,
): GradeBand | null {
  return (
    bands.find(
      (band) => valueBp >= band.minPercentBp && valueBp <= band.maxPercentBp,
    ) ?? null
  );
}

/**
 * Service validation of a scheme's bands (08 §5.1: non-overlapping,
 * contiguous, covering [0,10000] → `TST_GRADE_BANDS_INVALID`). Returns the
 * human-readable violations; empty array = valid.
 */
export function validateGradeBands(bands: readonly GradeBand[]): string[] {
  const issues: string[] = [];
  if (bands.length === 0) return ["A grading scheme needs at least one band."];
  const sorted = [...bands].sort((a, b) => a.minPercentBp - b.minPercentBp);
  for (const band of sorted) {
    if (band.minPercentBp > band.maxPercentBp) {
      issues.push(`Band '${band.grade}' has min above max.`);
    }
    if (band.minPercentBp < 0 || band.maxPercentBp > 10_000) {
      issues.push(`Band '${band.grade}' falls outside 0–10000 bp.`);
    }
  }
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (first !== undefined && first.minPercentBp !== 0) {
    issues.push("Bands must start at 0 bp.");
  }
  if (last !== undefined && last.maxPercentBp !== 10_000) {
    issues.push("Bands must end at 10000 bp.");
  }
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1] as GradeBand;
    const curr = sorted[i] as GradeBand;
    if (curr.minPercentBp !== prev.maxPercentBp + 1) {
      issues.push(
        `Bands '${prev.grade}' and '${curr.grade}' must be contiguous ` +
          "(next min = previous max + 1).",
      );
    }
  }
  return issues;
}

/* -------------------------------------------------------------------------- *
 * Rank — standard competition ranking "1224" (decision, 08 §6.4)
 * -------------------------------------------------------------------------- */

export interface RankableEntry<K> {
  key: K;
  /** Comparison score (percent bp). Ignored when not eligible. */
  scoreBp: number;
  /**
   * `false` for students ranked below all present ones (e.g. per-subject
   * ABSENT lines) — they receive rank `null` (08 §6.3).
   */
  eligible: boolean;
}

/**
 * Standard competition ranking (1224) on `scoreBp`, descending: equal scores
 * share a rank, the next rank skips by the tie size. No artificial
 * tie-breaker (rejected in 08 §6.4 — two students with 91.30% are both 2nd);
 * display ordering among ties is alphabetical, which is a UI concern, not a
 * rank concern. Ineligible entries map to `null`.
 */
export function rankStandardCompetition<K>(
  entries: readonly RankableEntry<K>[],
): Map<K, number | null> {
  const ranks = new Map<K, number | null>();
  const eligible = entries
    .filter((entry) => entry.eligible)
    .sort((a, b) => b.scoreBp - a.scoreBp);
  let position = 0;
  let lastScore: number | undefined;
  let lastRank = 0;
  for (const entry of eligible) {
    position += 1;
    const rank = entry.scoreBp === lastScore ? lastRank : position;
    ranks.set(entry.key, rank);
    lastScore = entry.scoreBp;
    lastRank = rank;
  }
  for (const entry of entries) {
    if (!entry.eligible) ranks.set(entry.key, null);
  }
  return ranks;
}
