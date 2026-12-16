import { z } from "zod";

import { asCivilDate, compareCivil, isValidCivilDate } from "@/lib/dates";

/**
 * Classes-module Zod schemas (ADR-9 — one schema, two parses): client forms
 * resolve against these, and the SAME schema re-parses at the write boundary
 * (offline enqueuers in `mutations.offline.ts`; Server Actions in
 * `actions.ts`). Wire shapes stay snake_case only inside the master.* args —
 * these schemas speak camelCase like the rest of the app.
 */

const name = z.string().trim().min(1, "Required").max(200);

// Deliberately NOT a type-guard refine: the branded CivilDate output would
// split react-hook-form's input/output types for no runtime gain.
const civilDate = z
  .string()
  .refine(
    (value: string): boolean => isValidCivilDate(value),
    "Expected a 'YYYY-MM-DD' date",
  );

/** ISO day-of-week, Monday = 1 (02 §3.7). */
export const dayOfWeekSchema = z.number().int().min(1).max(7);

/** Naive civil clock time `HH:MM` (ADR-8 — never UTC-converted). */
export const clockTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");

/* -------------------------------------------------------------------------- *
 * Structure (offline master.create / master.update payloads)
 * -------------------------------------------------------------------------- */

export const classFormSchema = z.object({
  name,
  levelOrder: z
    .number({ error: "Enter the level (e.g. 9 for 9th)" })
    .int()
    .min(0)
    .max(1000),
});
export type ClassFormInput = z.infer<typeof classFormSchema>;

export const sectionFormSchema = z.object({
  classId: z.uuid(),
  name: z.string().trim().min(1, "Required").max(50),
  capacity: z
    .number({ error: "Enter the seat capacity" })
    .int()
    .min(1, "Capacity must be at least 1")
    .max(1000),
});
export type SectionFormInput = z.infer<typeof sectionFormSchema>;

/** "Create batch" wizard: one name + dates → session AND its default batch. */
export const sessionBatchFormSchema = z
  .object({
    name,
    startDate: civilDate,
    endDate: civilDate,
  })
  .refine(
    (value) => {
      if (!isValidCivilDate(value.startDate) || !isValidCivilDate(value.endDate)) {
        return true; // field-level refines report these
      }
      return compareCivil(asCivilDate(value.startDate), asCivilDate(value.endDate)) < 0;
    },
    { message: "End date must be after the start date", path: ["endDate"] },
  );
export type SessionBatchFormInput = z.infer<typeof sessionBatchFormSchema>;

export const batchFormSchema = z.object({
  academicSessionId: z.uuid(),
  name,
});
export type BatchFormInput = z.infer<typeof batchFormSchema>;

export const renameSchema = z.object({ name });

/* -------------------------------------------------------------------------- *
 * Online-only Server Actions (03 §10.2 / 07 §1.5)
 * -------------------------------------------------------------------------- */

export const setCurrentSessionSchema = z.object({ sessionId: z.uuid() });
export type SetCurrentSessionInput = z.infer<typeof setCurrentSessionSchema>;

export const closeBatchSchema = z.object({ batchId: z.uuid() });
export type CloseBatchInput = z.infer<typeof closeBatchSchema>;

export const deleteClassSchema = z.object({ classId: z.uuid() });
export type DeleteClassInput = z.infer<typeof deleteClassSchema>;

export const deleteSectionSchema = z.object({ sectionId: z.uuid() });
export type DeleteSectionInput = z.infer<typeof deleteSectionSchema>;

/** Timetable slot placement (online-only; client mints the UUIDv7 PK). */
export const placeSlotSchema = z
  .object({
    slotId: z.uuidv7(),
    classId: z.uuid(),
    sectionId: z.uuid(),
    batchId: z.uuid(),
    subjectId: z.uuid(),
    teacherId: z.uuid().optional(),
    dayOfWeek: dayOfWeekSchema,
    startTime: clockTimeSchema,
    endTime: clockTimeSchema,
    room: z.string().trim().max(100).optional(),
    /** Substitute periods are real (07 §1.2) — explicit override only. */
    allowUnassignedTeacher: z.boolean().optional(),
  })
  .refine((value) => value.startTime < value.endTime, {
    message: "End time must be after the start time",
    path: ["endTime"],
  });
export type PlaceSlotInput = z.infer<typeof placeSlotSchema>;

export const removeSlotSchema = z.object({ slotId: z.uuid() });
export type RemoveSlotInput = z.infer<typeof removeSlotSchema>;
