import { z } from "zod";

import {
  addDaysCivil,
  asCivilDate,
  compareCivil,
  isValidCivilDate,
  toCivilDate,
  type CivilDate,
} from "@/lib/dates";
import { compareHlc, decodeHlc } from "@/lib/hlc";
import {
  CivilDateStringSchema,
  mutationType,
  UuidSchema,
  type MutationType,
} from "@/lib/sync-protocol";

/**
 * Attendance domain core (07 §5, sync spec §6 S-category) — the ISOMORPHIC
 * half of `attendance.markSheet`. Lives in `src/lib` because both sides of
 * the boundary need it (ADR-1 allows features→lib and server→lib, never
 * server→features):
 *
 * - the client enqueuer (`src/features/attendance/mutations.offline.ts`)
 *   validates args and constrains the register's date picker with
 *   {@link validateMarkWindow};
 * - the server rebase handler
 *   (`src/server/services/sync/handlers/attendance.mark-sheet.ts`) re-parses
 *   the SAME schema (ADR-9: one schema, two parses) and re-runs the SAME
 *   window/roster rules authoritatively;
 * - {@link planEntryMerge} is the pure S-category merge decision — union of
 *   exception sets, per-subject HLC LWW on overlap — exercised directly by
 *   the property suite in `src/offline/merge.property.test.ts` so a change
 *   to the merge rules fails without a database.
 *
 * ## The exception-based model (binding, 07 §5.2/§5.5)
 *
 * A sheet is the singleton "this section-day was marked" fact; entries exist
 * ONLY for deviations from *present* — plus **explicit `status='present'`
 * override entries** when a previously-recorded exception is corrected back
 * to present (never a delete: a delete has no tombstone to ship through pull
 * and would lose LWW against the stale exception on another device).
 */

/* -------------------------------------------------------------------------- *
 * Statuses / mutation identity
 * -------------------------------------------------------------------------- */

export const ATTENDANCE_STATUSES = [
  "present",
  "absent",
  "late",
  "leave",
  "half_day",
] as const;
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];

export const AttendanceStatusSchema = z.enum(ATTENDANCE_STATUSES);

export const APPROVAL_STATUSES = ["pending", "approved", "rejected"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export const ApprovalStatusSchema = z.enum(APPROVAL_STATUSES);

export const SHEET_TYPES = ["student", "teacher"] as const;
export type AttendanceSheetType = (typeof SHEET_TYPES)[number];

/** The one semantic op for student AND teacher sheets (03 §10.2). */
export const MARK_SHEET_MUTATION_TYPE: MutationType =
  mutationType("attendance.markSheet");

/** Current wire generation of `attendance.markSheet` args. */
export const MARK_SHEET_OP_SCHEMA = 1;

/* -------------------------------------------------------------------------- *
 * Wire args (opSchema 1)
 * -------------------------------------------------------------------------- */

export const MarkSheetEntryArgSchema = z
  .object({
    /** Client-minted UUIDv7, or the EXISTING entry id when correcting. */
    entryId: UuidSchema,
    studentId: UuidSchema.optional(),
    teacherId: UuidSchema.optional(),
    status: AttendanceStatusSchema,
    remarks: z.string().trim().max(500).nullish(),
    /** Teacher self-leave request seam (07 §5.2, Open Q8 ratified). */
    approvalStatus: ApprovalStatusSchema.nullish(),
  })
  .refine(
    (entry) => (entry.studentId === undefined) !== (entry.teacherId === undefined),
    { message: "Exactly one of studentId / teacherId is required" },
  );
export type MarkSheetEntryArg = z.infer<typeof MarkSheetEntryArgSchema>;

/**
 * One save of a register = one mutation: sheet natural key + the CURRENT
 * exception set (plus explicit present overrides). Entries the payload does
 * not mention are left untouched by the merge — that is what makes the
 * server-side union safe against concurrent markers.
 */
export const MarkSheetArgsSchema = z
  .object({
    sheetType: z.enum(SHEET_TYPES),
    /** Client-minted UUIDv7; the ack's `effects.sheetId` may differ (§6). */
    sheetId: UuidSchema,
    classId: UuidSchema.optional(),
    sectionId: UuidSchema.optional(),
    batchId: UuidSchema.optional(),
    date: CivilDateStringSchema,
    notes: z.string().trim().max(1000).nullish(),
    /** Empty array is legal: an all-present day still creates the sheet. */
    entries: z.array(MarkSheetEntryArgSchema).max(1000),
  })
  .superRefine((args, ctx) => {
    if (args.sheetType === "student") {
      if (
        args.classId === undefined ||
        args.sectionId === undefined ||
        args.batchId === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          message:
            "Student sheets require the class/section/batch triple (chk_attendance_sheets_scope)",
          path: ["classId"],
        });
      }
      if (args.entries.some((entry) => entry.studentId === undefined)) {
        ctx.addIssue({
          code: "custom",
          message: "Student-sheet entries must reference students",
          path: ["entries"],
        });
      }
    } else {
      if (
        args.classId !== undefined ||
        args.sectionId !== undefined ||
        args.batchId !== undefined
      ) {
        ctx.addIssue({
          code: "custom",
          message:
            "Teacher sheets carry no class/section/batch (chk_attendance_sheets_scope)",
          path: ["classId"],
        });
      }
      if (args.entries.some((entry) => entry.teacherId === undefined)) {
        ctx.addIssue({
          code: "custom",
          message: "Teacher-sheet entries must reference teachers",
          path: ["entries"],
        });
      }
    }
    const subjects = args.entries.map(
      (entry) => entry.studentId ?? entry.teacherId ?? "",
    );
    if (new Set(subjects).size !== subjects.length) {
      ctx.addIssue({
        code: "custom",
        message:
          "At most one entry per student/teacher per sheet (uq_attendance_entries)",
        path: ["entries"],
      });
    }
    const ids = args.entries.map((entry) => entry.entryId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: "custom",
        message: "entryIds must be unique within one save",
        path: ["entries"],
      });
    }
  });
export type MarkSheetArgs = z.infer<typeof MarkSheetArgsSchema>;

/** Shape of the `effects` block a markSheet ack carries (push §5). */
export interface MarkSheetEffects {
  /** Canonical sheet id after the natural-key upsert (may differ). */
  sheetId: string;
  /** Local `entryId` → canonical entry id (existing rows keep their ids). */
  entryIds: Record<string, string>;
  rowVersions: string[];
}

/* -------------------------------------------------------------------------- *
 * Backdate window (07 §5.7, binding)
 * -------------------------------------------------------------------------- */

export interface MarkWindowInput {
  /** The sheet's civil date. */
  date: CivilDate;
  /**
   * CAPTURE time in epoch millis — the mutation's (clamped) HLC physical
   * component, NOT server apply time: a sheet marked on the 26th and synced
   * on the 30th is legitimate; one created on the 30th for the 20th is not.
   */
  captureMs: number;
  /** Institute IANA timezone (`institute_settings.timezone`). */
  timeZone: string;
  /** `institute_settings.attendance_backdate_limit_days` (default 3). */
  backdateLimitDays: number;
  /** Admins may backdate to the academic session's start (07 §5.7). */
  isAdmin: boolean;
  /** Admin lower bound: the batch's academic-session `start_date`. */
  sessionStart?: CivilDate | undefined;
}

export type MarkWindowResult =
  | { ok: true }
  | { ok: false; code: "ATT_FUTURE_DATE" | "ATT_BACKDATE_LIMIT"; message: string };

/** Deterministic policy check — identical on the client (UX) and server (law). */
export function validateMarkWindow(input: MarkWindowInput): MarkWindowResult {
  const captureDay = toCivilDate(new Date(input.captureMs), input.timeZone);
  if (compareCivil(input.date, captureDay) > 0) {
    return {
      ok: false,
      code: "ATT_FUTURE_DATE",
      message: "Attendance cannot be marked for a future date.",
    };
  }
  if (input.isAdmin) {
    if (
      input.sessionStart !== undefined &&
      compareCivil(input.date, input.sessionStart) < 0
    ) {
      return {
        ok: false,
        code: "ATT_BACKDATE_LIMIT",
        message: "Attendance cannot predate the academic session.",
      };
    }
    return { ok: true };
  }
  const limit = Math.max(0, Math.trunc(input.backdateLimitDays));
  const floor = addDaysCivil(captureDay, -limit);
  if (compareCivil(input.date, floor) < 0) {
    return {
      ok: false,
      code: "ATT_BACKDATE_LIMIT",
      message: `Attendance can be back-dated at most ${limit} day(s).`,
    };
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- *
 * Roster derivation (07 §5.3/§5.7: the roster is date-sensitive)
 * -------------------------------------------------------------------------- */

/** Wire/mirror-shaped enrollment fields the roster rule needs. */
export interface EnrollmentLike {
  status: string;
  /** Civil `'YYYY-MM-DD'`. */
  enrolled_on: string;
  ended_on?: string | null;
}

/**
 * Active-on-date rule (07 §5.3): `enrolled_on <= d AND (ended_on IS NULL OR
 * ended_on >= d)`, where an enrollment with no `ended_on` counts only while
 * its status is still `active` (an ended status without an end date is not
 * "active forever"). Malformed dates read as inactive — testimony about them
 * is flagged at rebase, never guessed at.
 */
export function isEnrollmentActiveOn(
  enrollment: EnrollmentLike,
  date: CivilDate,
): boolean {
  if (!isValidCivilDate(enrollment.enrolled_on)) return false;
  if (compareCivil(asCivilDate(enrollment.enrolled_on), date) > 0) return false;
  const endedOn = enrollment.ended_on;
  if (endedOn !== null && endedOn !== undefined) {
    if (!isValidCivilDate(endedOn)) return false;
    return compareCivil(asCivilDate(endedOn), date) >= 0;
  }
  return enrollment.status === "active";
}

/* -------------------------------------------------------------------------- *
 * S-category entry merge (sync spec §6): union + per-subject HLC LWW
 * -------------------------------------------------------------------------- */

/** Server-side state of one existing entry, keyed by its subject. */
export interface ExistingEntryState {
  id: string;
  status: AttendanceStatus;
  remarks: string | null;
  approvalStatus: string | null;
  /** Encoded per-entry LWW key (`attendance_entries.hlc`). */
  hlc: string;
}

/** One incoming entry normalized onto its subject key. */
export interface IncomingEntry {
  entryId: string;
  /** `studentId` or `teacherId` — the per-sheet natural key member. */
  subjectId: string;
  status: AttendanceStatus;
  remarks: string | null;
  approvalStatus: string | null;
}

export type EntryMergeDecision =
  /** No existing entry for the subject → union brings it in. */
  | { kind: "insert"; entry: IncomingEntry }
  /** Incoming HLC is newer → overwrite; the OLD value is the archived loser. */
  | {
      kind: "update";
      id: string;
      entry: IncomingEntry;
      losing: Pick<ExistingEntryState, "status" | "remarks" | "approvalStatus" | "hlc">;
    }
  /** Incoming HLC is older → drop; the INCOMING value is the archived loser. */
  | { kind: "stale"; id: string; entry: IncomingEntry; winningHlc: string }
  /** Equal HLC = the same write replayed (idempotency) — nothing to do. */
  | { kind: "noop"; id: string; entry: IncomingEntry };

/**
 * The pure S-category merge decision (07 §5.5, sync-decision §6): entries
 * UNION per subject; overlapping subjects resolve by per-entry HLC LWW with
 * the losing value archived either way (an explicit `present` override with
 * a later HLC beats a stale `absent` — corrections propagate, never delete).
 * Ties lose by design: an equal HLC can only be the same write replayed, and
 * `(deviceId, mutationId)` idempotency answers replays before merge runs.
 */
export function planEntryMerge(
  existing: ReadonlyMap<string, ExistingEntryState>,
  incoming: readonly IncomingEntry[],
  incomingHlc: string,
): EntryMergeDecision[] {
  const incomingDecoded = decodeHlc(incomingHlc);
  return incoming.map((entry): EntryMergeDecision => {
    const current = existing.get(entry.subjectId);
    if (current === undefined) return { kind: "insert", entry };
    const cmp = compareHlc(incomingDecoded, decodeHlc(current.hlc));
    if (cmp > 0) {
      return {
        kind: "update",
        id: current.id,
        entry,
        losing: {
          status: current.status,
          remarks: current.remarks,
          approvalStatus: current.approvalStatus,
          hlc: current.hlc,
        },
      };
    }
    if (cmp < 0) {
      return { kind: "stale", id: current.id, entry, winningHlc: current.hlc };
    }
    return { kind: "noop", id: current.id, entry };
  });
}

/**
 * Fold one save into an entry-state map — the EXACT reduction the rebase
 * handler performs after {@link planEntryMerge} (used by the property suite
 * to prove two-device convergence without a database). Returns a new map;
 * the input is not mutated.
 */
export function applyEntryMerge(
  state: ReadonlyMap<string, ExistingEntryState>,
  incoming: readonly IncomingEntry[],
  incomingHlc: string,
): Map<string, ExistingEntryState> {
  const next = new Map(state);
  for (const decision of planEntryMerge(state, incoming, incomingHlc)) {
    if (decision.kind === "insert") {
      next.set(decision.entry.subjectId, {
        id: decision.entry.entryId,
        status: decision.entry.status,
        remarks: decision.entry.remarks,
        approvalStatus: decision.entry.approvalStatus,
        hlc: incomingHlc,
      });
    } else if (decision.kind === "update") {
      next.set(decision.entry.subjectId, {
        id: decision.id, // existing rows keep their identity (uq per subject)
        status: decision.entry.status,
        remarks: decision.entry.remarks,
        approvalStatus: decision.entry.approvalStatus,
        hlc: incomingHlc,
      });
    }
    // stale / noop: state unchanged
  }
  return next;
}

/* -------------------------------------------------------------------------- *
 * Attendance percentage (07 §5.7 — binding for ALL consumers)
 * -------------------------------------------------------------------------- */

export interface AttendanceCounts {
  present: number;
  absent: number;
  late: number;
  leave: number;
  half_day: number;
}

export const EMPTY_ATTENDANCE_COUNTS: AttendanceCounts = {
  present: 0,
  absent: 0,
  late: 0,
  leave: 0,
  half_day: 0,
};

/**
 * `attendance % = (present + late + 0.5 × half_day) / (school_days − leave_days)`
 * — `late` counts as present (punctuality is tracked separately), `half_day`
 * counts half, `leave` is excused (removed from the denominator), `absent`
 * counts zero. School days = days with a sheet. Returns `null` when the
 * denominator is 0 (no sheet ⇒ no data — 07 §5.7).
 */
export function attendancePercentage(counts: AttendanceCounts): number | null {
  const schoolDays =
    counts.present + counts.absent + counts.late + counts.leave + counts.half_day;
  const denominator = schoolDays - counts.leave;
  if (denominator <= 0) return null;
  return ((counts.present + counts.late + 0.5 * counts.half_day) / denominator) * 100;
}
