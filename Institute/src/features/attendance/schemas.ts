/**
 * Attendance schemas (06 §5: one schema, two parses). The wire-args schema
 * and the pure domain rules live in `src/lib/attendance.ts` so the server
 * rebase handler parses the SAME shapes (ADR-1: server may import lib, never
 * features) — this module is the feature-side surface for them.
 */
export {
  ApprovalStatusSchema,
  ATTENDANCE_STATUSES,
  AttendanceStatusSchema,
  attendancePercentage,
  EMPTY_ATTENDANCE_COUNTS,
  isEnrollmentActiveOn,
  MARK_SHEET_MUTATION_TYPE,
  MARK_SHEET_OP_SCHEMA,
  MarkSheetArgsSchema,
  MarkSheetEntryArgSchema,
  validateMarkWindow,
  type ApprovalStatus,
  type AttendanceCounts,
  type AttendanceSheetType,
  type AttendanceStatus,
  type MarkSheetArgs,
  type MarkSheetEffects,
  type MarkSheetEntryArg,
} from "@/lib/attendance";
