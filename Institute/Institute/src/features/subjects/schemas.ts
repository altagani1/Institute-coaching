import { z } from "zod";

/**
 * Subjects-module Zod schemas (ADR-9). Subject `code` is uppercase-normalized
 * at this boundary by design — `PHY-11` and `phy-11` collide (07 §2.7).
 */

export const subjectFormSchema = z.object({
  name: z.string().trim().min(1, "Required").max(200),
  code: z
    .string()
    .trim()
    .min(1, "Required")
    .max(32)
    .transform((value) => value.toUpperCase()),
});
export type SubjectFormInput = z.input<typeof subjectFormSchema>;
export type SubjectFormOutput = z.output<typeof subjectFormSchema>;

export const deleteSubjectSchema = z.object({ subjectId: z.uuid() });
export type DeleteSubjectInput = z.infer<typeof deleteSubjectSchema>;

/**
 * Teacher-assignment write (03 §10.2 — a Server Action; it bumps
 * `sync_scope_versions`). The client mints the row's UUIDv7 PK before submit
 * so a double-click or network retry replays idempotently (03 §7.2).
 */
export const assignTeacherSchema = z.object({
  assignmentId: z.uuidv7(),
  teacherId: z.uuid(),
  subjectId: z.uuid(),
  classId: z.uuid(),
  sectionId: z.uuid(),
  batchId: z.uuid(),
});
export type AssignTeacherInput = z.infer<typeof assignTeacherSchema>;

export const endAssignmentSchema = z.object({ assignmentId: z.uuid() });
export type EndAssignmentInput = z.infer<typeof endAssignmentSchema>;
