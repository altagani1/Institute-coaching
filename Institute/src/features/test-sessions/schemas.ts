import { z } from "zod";

import { asCivilDate, compareCivil, isValidCivilDate } from "@/lib/dates";

/**
 * Test-sessions Zod schemas (ADR-9 — one schema, two parses): client forms
 * resolve against these and the services re-parse them at the write boundary.
 * Sessions/tests are Category R — synced tables (pulled to teacher mirrors)
 * whose writes are ONLINE-ONLY Server Actions (08 §5.1: "teachers *enter
 * marks* offline; they *create tests* online"), so there is no
 * `mutations.offline.ts` in this module.
 */

const civilDate = z
  .string()
  .refine(
    (value: string): boolean => isValidCivilDate(value),
    "Expected a 'YYYY-MM-DD' date",
  );

export const TEST_SESSION_TYPES = [
  "monthly",
  "mid_term",
  "final",
  "custom",
] as const;
export type TestSessionTypeValue = (typeof TEST_SESSION_TYPES)[number];

export const TEST_SESSION_STATUSES = [
  "draft",
  "scheduled",
  "ongoing",
  "completed",
  "published",
] as const;
export type TestSessionStatusValue = (typeof TEST_SESSION_STATUSES)[number];

/** Manual status progression (draft→scheduled→ongoing→completed; publish is
 *  module 13's `publishResults`, never this action — 08 §5.2). */
export const SETTABLE_SESSION_STATUSES = [
  "draft",
  "scheduled",
  "ongoing",
  "completed",
] as const;

const dateRangeRefine = {
  check: (value: { startDate: string; endDate: string }): boolean => {
    if (!isValidCivilDate(value.startDate) || !isValidCivilDate(value.endDate)) {
      return true; // field-level refines report these
    }
    return (
      compareCivil(asCivilDate(value.startDate), asCivilDate(value.endDate)) <= 0
    );
  },
  message: "End date must not be before the start date",
};

export const createTestSessionSchema = z
  .object({
    /** Client-minted UUIDv7 (idempotent replay key, 03 §7.2 regime 2). */
    sessionId: z.uuid(),
    name: z.string().trim().min(1, "Required").max(200),
    sessionType: z.enum(TEST_SESSION_TYPES),
    /** Defaults to the current academic session when omitted. */
    academicSessionId: z.uuid().optional(),
    /** Defaults to the institute's default-flagged scheme when omitted. */
    gradingSchemeId: z.uuid().optional(),
    startDate: civilDate,
    endDate: civilDate,
  })
  .refine(dateRangeRefine.check, {
    message: dateRangeRefine.message,
    path: ["endDate"],
  });
export type CreateTestSessionInput = z.infer<typeof createTestSessionSchema>;

export const updateTestSessionSchema = z
  .object({
    sessionId: z.uuid(),
    name: z.string().trim().min(1).max(200).optional(),
    gradingSchemeId: z.uuid().optional(),
    startDate: civilDate.optional(),
    endDate: civilDate.optional(),
    /** Manual lifecycle flips; publishing happens via marks' publishResults. */
    status: z.enum(SETTABLE_SESSION_STATUSES).optional(),
  })
  .refine(
    (value) =>
      value.startDate === undefined ||
      value.endDate === undefined ||
      dateRangeRefine.check({ startDate: value.startDate, endDate: value.endDate }),
    { message: dateRangeRefine.message, path: ["endDate"] },
  );
export type UpdateTestSessionInput = z.infer<typeof updateTestSessionSchema>;

/** Create/edit ONE test cell of the session matrix (08 §5.2). */
export const upsertTestSchema = z.object({
  /** Client-minted UUIDv7 for create; the existing id for edit. */
  testId: z.uuid(),
  testSessionId: z.uuid(),
  subjectId: z.uuid(),
  classId: z.uuid(),
  /** `null`/omitted = whole class (all sections) — partial-unique member. */
  sectionId: z.uuid().nullish(),
  /** Defaults to the session's academic session's active batch when omitted. */
  batchId: z.uuid().optional(),
  /** Defaults from `teacher_assignments` for the group when omitted. */
  teacherId: z.uuid().nullish(),
  /** Finalized papers only (08 §5.2); optional link. */
  paperId: z.uuid().nullish(),
  testDate: civilDate,
  durationMinutes: z.int().min(5).max(600),
  totalMarks: z.int().min(1, "Total marks must be positive").max(1000),
  passingMarks: z.int().min(0).max(1000).nullish(),
});
export type UpsertTestInput = z.infer<typeof upsertTestSchema>;

/** Bulk helper: "add all subjects for class 9th-A" (one test per subject). */
export const bulkCreateTestsSchema = z.object({
  testSessionId: z.uuid(),
  classId: z.uuid(),
  sectionId: z.uuid().nullish(),
  batchId: z.uuid().optional(),
  testDate: civilDate,
  durationMinutes: z.int().min(5).max(600),
  totalMarks: z.int().min(1).max(1000),
  passingMarks: z.int().min(0).max(1000).nullish(),
  /** id → client-minted test UUIDv7 (idempotent replays keep one id/subject). */
  testIdsBySubject: z.record(z.uuid(), z.uuid()),
});
export type BulkCreateTestsInput = z.infer<typeof bulkCreateTestsSchema>;

export const deleteTestSchema = z.object({ testId: z.uuid() });
export type DeleteTestInput = z.infer<typeof deleteTestSchema>;
