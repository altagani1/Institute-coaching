import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";

/**
 * Teachers-module schemas (07 §4) — ONE schema, TWO parses (ADR-9): the
 * react-hook-form resolver parses on the client; the Server Action or the
 * outbox enqueuer re-parses before anything leaves the form. Client-safe:
 * no server imports.
 */

export const GENDERS = ["male", "female", "other"] as const;
export const EMPLOYMENT_STATUSES = [
  "active",
  "on_leave",
  "resigned",
  "terminated",
] as const;
export type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number];

export const GENDER_LABEL: Record<(typeof GENDERS)[number], string> = {
  male: "Male",
  female: "Female",
  other: "Other",
};

export const EMPLOYMENT_STATUS_LABEL: Record<EmploymentStatus, string> = {
  active: "Active",
  on_leave: "On leave",
  resigned: "Resigned",
  terminated: "Terminated",
};

// Explicitly boolean-typed predicate: the `isValidCivilDate` type guard
// would otherwise brand the schema output and fight react-hook-form.
const civil = z
  .string()
  .refine((value: string): boolean => isValidCivilDate(value), "Pick a valid date");

/** MoneyInput transport: integer paisa as a decimal string. */
const paisaString = z
  .string()
  .regex(/^\d{1,15}$/, "Enter an amount");

/** PhoneInput transport: normalized local mobile (`03001234567`) or empty. */
const localPhone = z
  .string()
  .regex(/^0\d{9,10}$/, "Enter a valid Pakistani phone number")
  .or(z.literal(""));

/** CNIC with or without dashes; empty allowed. */
const cnicInput = z
  .string()
  .trim()
  .refine(
    (value) => value === "" || /^\d{13}$/.test(value.replace(/\D/g, "")),
    "Enter the 13-digit CNIC",
  );

/** Normalized local phone → E.164 `+92…` wire value (or null). */
export function localPhoneToE164(local: string): string | null {
  if (local === "") return null;
  return `+92${local.slice(1)}`;
}

/** E.164 `+92…` wire value → normalized local `0…` (or empty). */
export function e164ToLocalPhone(e164: string | null | undefined): string {
  if (e164 === null || e164 === undefined || e164 === "") return "";
  return e164.startsWith("+92") ? `0${e164.slice(3)}` : e164;
}

/* -------------------------------------------------------------------------- *
 * Profile
 * -------------------------------------------------------------------------- */

export const qualificationFormSchema = z.object({
  degree: z.string().trim().min(1, "Degree is required").max(200),
  institution: z.string().trim().max(200),
  yearCompleted: z
    .string()
    .regex(/^(19|20)\d{2}$/, "Enter a 4-digit year")
    .or(z.literal("")),
  grade: z.string().trim().max(50),
});
export type QualificationFormInput = z.infer<typeof qualificationFormSchema>;

export const teacherProfileSchema = z.object({
  fullName: z.string().trim().min(1, "Name is required").max(200),
  gender: z.enum(GENDERS),
  joiningDate: civil,
  phone: localPhone,
  address: z.string().trim().max(500),
  experienceYears: z
    .string()
    .regex(/^\d{1,2}$/, "Enter years (0–80)")
    .or(z.literal("")),
  cnic: cnicInput,
});
export type TeacherProfileInput = z.infer<typeof teacherProfileSchema>;

/** New-teacher sheet: profile + salary terms + qualification quick-add. */
export const createTeacherSchema = teacherProfileSchema.extend({
  monthlySalaryPaisa: paisaString,
  qualifications: z.array(qualificationFormSchema).max(10),
});
export type CreateTeacherInput = z.infer<typeof createTeacherSchema>;

/* -------------------------------------------------------------------------- *
 * Satellite rows
 * -------------------------------------------------------------------------- */

export const performanceNoteSchema = z.object({
  body: z.string().trim().min(1, "Write the note first").max(2000),
  /** "" = unrated; otherwise 1–5. */
  rating: z.string().regex(/^[1-5]$/).or(z.literal("")),
});
export type PerformanceNoteInput = z.infer<typeof performanceNoteSchema>;

export const salaryRevisionSchema = z.object({
  effectiveFrom: civil,
  monthlySalaryPaisa: paisaString,
  reason: z.string().trim().max(500),
});
export type SalaryRevisionInput = z.infer<typeof salaryRevisionSchema>;

export const employmentStatusChangeSchema = z.object({
  teacherId: z.uuid(),
  status: z.enum(EMPLOYMENT_STATUSES),
  /** Leaving/return date driving assignment end dates (07 §4.2). */
  effectiveFrom: civil,
});
export type EmploymentStatusChangeInput = z.infer<
  typeof employmentStatusChangeSchema
>;

export const deleteQualificationSchema = z.object({
  qualificationId: z.uuid(),
  teacherId: z.uuid(),
});
export type DeleteQualificationInput = z.infer<typeof deleteQualificationSchema>;

/** Server-side variant of createTeacher (id minted server-side). */
export const createTeacherActionSchema = createTeacherSchema;

/* -------------------------------------------------------------------------- *
 * Salary-terms effective-date logic (07 §4.1)
 * -------------------------------------------------------------------------- *
 *
 * Lives in schemas.ts (the feature's server-shareable leaf contract, ADR-1
 * boundaries): the `reviseSalary` Server Action uses it to decide whether a
 * new revision moves the CURRENT salary, and the Salary tab uses it against
 * the Dexie mirror to label the active row and any scheduled raise. Civil
 * `'YYYY-MM-DD'` strings compare lexicographically (ADR-8) — no Date math,
 * no timezone-shifted "today" bugs; callers resolve today in the institute's
 * zone.
 */

export interface SalaryRevisionLike {
  /** Civil `'YYYY-MM-DD'`. */
  effective_from: string;
  /** Integer paisa — decimal string on the wire/mirror, bigint off Prisma. */
  monthly_salary_paisa: string | number | bigint;
}

export function revisionPaisa(revision: SalaryRevisionLike): bigint {
  return BigInt(revision.monthly_salary_paisa);
}

/**
 * The revision that governs `today`: the one with the LATEST
 * `effective_from` not in the future. `undefined` when no revision is
 * effective yet (fall back to the teacher row's current salary).
 */
export function activeRevision<T extends SalaryRevisionLike>(
  revisions: readonly T[],
  today: string,
): T | undefined {
  let active: T | undefined;
  for (const revision of revisions) {
    if (revision.effective_from > today) continue;
    if (active === undefined || revision.effective_from > active.effective_from) {
      active = revision;
    }
  }
  return active;
}

/**
 * Current effective salary in paisa: the active revision's amount, or
 * `fallbackPaisa` (the teacher row's stored salary) when no revision has
 * come into effect.
 */
export function effectiveSalaryPaisa(
  revisions: readonly SalaryRevisionLike[],
  fallbackPaisa: bigint,
  today: string,
): bigint {
  const active = activeRevision(revisions, today);
  return active === undefined ? fallbackPaisa : revisionPaisa(active);
}

/** The next scheduled (future-dated) revision, earliest first. */
export function nextScheduledRevision<T extends SalaryRevisionLike>(
  revisions: readonly T[],
  today: string,
): T | undefined {
  let next: T | undefined;
  for (const revision of revisions) {
    if (revision.effective_from <= today) continue;
    if (next === undefined || revision.effective_from < next.effective_from) {
      next = revision;
    }
  }
  return next;
}
