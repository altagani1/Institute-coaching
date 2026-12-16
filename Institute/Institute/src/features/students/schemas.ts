import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";
import { newId } from "@/lib/ids";
import {
  CivilDateStringSchema,
  mutationType,
  UuidV7Schema,
} from "@/lib/sync-protocol";

/**
 * Students module schemas (07 §3) — ONE schema, two parses (ADR-9): the
 * admission wizard resolves against {@link admissionFormSchema}; the enqueuer
 * re-parses {@link AdmitStudentArgsSchema} (the wire shape) and the server
 * rebase handler (`handlers/students.admit.ts`) parses the SAME schema, so
 * nothing sync-shaped crosses the wire unvalidated.
 *
 * PII travels as NORMALIZED plaintext on the wire (TLS) — 13-digit CNIC,
 * `0300…` local phones — and is encrypted at rest server-side
 * (`src/server/crypto/pii.ts`): `cnic_enc`/`b_form_enc` + `cnic_hash`,
 * `phone_enc` + `phone_hash` + `phone_last4`. The client mirror only ever
 * holds ciphertext + display-safe derivatives.
 */

/* -------------------------------------------------------------------------- *
 * Mutation type
 * -------------------------------------------------------------------------- */

export const STUDENTS_ADMIT = mutationType("students.admit");
/** Current op-schema generation for `students.admit` captures. */
export const STUDENTS_ADMIT_OP_SCHEMA = 1;

/* -------------------------------------------------------------------------- *
 * Enum vocabularies (mirror the Postgres enums — 02/_base.prisma)
 * -------------------------------------------------------------------------- */

export const GENDERS = ["male", "female", "other"] as const;
export type Gender = (typeof GENDERS)[number];

export const GUARDIAN_RELATIONSHIPS = [
  "father",
  "mother",
  "brother",
  "sister",
  "grandparent",
  "uncle",
  "aunt",
  "other",
] as const;
export type GuardianRelationship = (typeof GUARDIAN_RELATIONSHIPS)[number];

export const STUDENT_STATUSES = ["active", "inactive", "alumni"] as const;

/** `end_reason` vocabulary for deactivation (07 §3.2). */
export const WITHDRAW_REASONS = [
  "left",
  "expelled",
  "long_absence",
  "fees_default",
  "other",
] as const;
export type WithdrawReason = (typeof WITHDRAW_REASONS)[number];

export const WITHDRAW_REASON_LABELS: Record<WithdrawReason, string> = {
  left: "Left the institute",
  expelled: "Expelled",
  long_absence: "Long absence",
  fees_default: "Fees default",
  other: "Other",
};

/* -------------------------------------------------------------------------- *
 * Wire primitives
 * -------------------------------------------------------------------------- */

const name = z.string().trim().min(1).max(200);
const shortText = z.string().trim().min(1).max(200);
const longText = z.string().trim().min(1).max(2000);

/** Normalized CNIC/B-Form: exactly 13 digits (client strips dashes). */
export const CnicWireSchema = z
  .string()
  .regex(/^\d{13}$/, "CNIC / B-Form must be 13 digits");

/** Normalized local Pakistani phone (`PhoneInput` output): `0` + 10 digits. */
export const PhoneWireSchema = z
  .string()
  .regex(/^0\d{10}$/, "Enter a valid 11-digit phone number (0300 1234567)");

const civil = CivilDateStringSchema;

/* -------------------------------------------------------------------------- *
 * students.admit — aggregate wire args (07 §3.2 step 5, 06 §5.4)
 * -------------------------------------------------------------------------- */

export const AdmitPhoneArgsSchema = z.object({
  id: UuidV7Schema,
  phone: PhoneWireSchema,
  label: shortText.optional(),
  is_primary: z.boolean(),
  sms_enabled: z.boolean(),
});
export type AdmitPhoneArgs = z.infer<typeof AdmitPhoneArgsSchema>;

export const AdmitGuardianArgsSchema = z.object({
  id: UuidV7Schema,
  full_name: name,
  relationship: z.enum(GUARDIAN_RELATIONSHIPS),
  cnic: CnicWireSchema.optional(),
  occupation: shortText.optional(),
  is_primary: z.boolean(),
  is_emergency_contact: z.boolean(),
  phones: z.array(AdmitPhoneArgsSchema).max(5),
});
export type AdmitGuardianArgs = z.infer<typeof AdmitGuardianArgsSchema>;

export const AdmitStudentArgsSchema = z
  .object({
    student: z.object({
      /** Client-minted UUIDv7 (ADR-3) — referenceable before sync. */
      id: UuidV7Schema,
      full_name: name,
      father_name: name.optional(),
      gender: z.enum(GENDERS),
      date_of_birth: civil.optional(),
      b_form_cnic: CnicWireSchema.optional(),
      address: longText.optional(),
      city: shortText.optional(),
      admission_date: civil,
      emergency_notes: longText.optional(),
    }),
    guardians: z.array(AdmitGuardianArgsSchema).min(1).max(6),
    enrollment: z.object({
      id: UuidV7Schema,
      class_id: z.uuid(),
      section_id: z.uuid(),
      batch_id: z.uuid(),
      enrolled_on: civil,
    }),
    subjects: z.array(z.object({ id: UuidV7Schema, subject_id: z.uuid() })).max(40),
    /** Admission-time remarks → written as a `student_notes` row at apply. */
    note: longText.optional(),
  })
  .superRefine((args, ctx) => {
    const primaries = args.guardians.filter((g) => g.is_primary).length;
    if (primaries !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["guardians"],
        message: "Exactly one guardian must be marked primary",
      });
    }
    const primaryPhones = args.guardians
      .flatMap((g) => g.phones)
      .filter((p) => p.is_primary).length;
    if (primaryPhones > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["guardians"],
        message: "Only one phone number can be the primary contact",
      });
    }
    const subjectIds = args.subjects.map((s) => s.subject_id);
    if (new Set(subjectIds).size !== subjectIds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["subjects"],
        message: "Duplicate subject selection",
      });
    }
  });
export type AdmitStudentArgs = z.infer<typeof AdmitStudentArgsSchema>;

/** Every entity the aggregate touches — parking keys + per-record chips. */
export function admitEntityIds(args: AdmitStudentArgs): string[] {
  return [
    args.student.id,
    args.enrollment.id,
    ...args.guardians.map((g) => g.id),
    ...args.guardians.flatMap((g) => g.phones.map((p) => p.id)),
    ...args.subjects.map((s) => s.id),
  ];
}

/* -------------------------------------------------------------------------- *
 * Admission wizard form schema (06 §5.4: master schema + step sub-schemas)
 * -------------------------------------------------------------------------- */

// NOTE: refine callbacks are annotated `: boolean` so TS 5.5 inferred type
// predicates don't leak the CivilDate brand into react-hook-form generics.
const civilOrEmpty = z
  .string()
  .refine((value): boolean => value === "" || isValidCivilDate(value), {
    message: "Pick a valid date",
  });

const civilRequired = (message: string) =>
  z.string().refine((value): boolean => isValidCivilDate(value), message);

/** Free-text CNIC field: empty, or normalizes to 13 digits. */
const cnicFormField = z.string().refine(
  (value) => {
    const digits = value.replace(/\D/g, "");
    return value.trim() === "" || digits.length === 13;
  },
  { message: "CNIC / B-Form must have 13 digits" },
);

export const personalStepSchema = z.object({
  fullName: name,
  fatherName: z.string().trim().max(200),
  gender: z.enum(GENDERS),
  dateOfBirth: civilOrEmpty,
  bFormCnic: cnicFormField,
  address: z.string().trim().max(2000),
  city: z.string().trim().max(200),
  admissionDate: civilRequired("Pick the admission date"),
  emergencyNotes: z.string().trim().max(2000),
});

export const phoneFormSchema = z.object({
  phone: PhoneWireSchema,
  label: z.string().trim().max(200),
  isPrimary: z.boolean(),
  smsEnabled: z.boolean(),
});

export const guardianFormSchema = z.object({
  fullName: name,
  relationship: z.enum(GUARDIAN_RELATIONSHIPS),
  cnic: cnicFormField,
  occupation: z.string().trim().max(200),
  isPrimary: z.boolean(),
  isEmergencyContact: z.boolean(),
  phones: z.array(phoneFormSchema).max(5),
});

/** Cross-guardian rules attach to the ARRAY so the master schema keeps them. */
export const guardiansArraySchema = z
  .array(guardianFormSchema)
  .min(1, "Add at least one guardian")
  .max(6)
  .superRefine((guardians, ctx) => {
    if (guardians.filter((g) => g.isPrimary).length !== 1) {
      ctx.addIssue({
        code: "custom",
        message: "Mark exactly one guardian as primary",
      });
    }
    if (guardians.every((g) => g.phones.length === 0)) {
      ctx.addIssue({
        code: "custom",
        message: "Add at least one phone number",
      });
    }
    const primaryPhones = guardians
      .flatMap((g) => g.phones)
      .filter((p) => p.isPrimary).length;
    if (primaryPhones > 1) {
      ctx.addIssue({
        code: "custom",
        message: "Only one phone can be the primary contact",
      });
    }
  });

export const guardiansStepSchema = z.object({ guardians: guardiansArraySchema });

export const enrollmentStepSchema = z.object({
  batchId: z.uuid({ error: "Pick a batch" }),
  classId: z.uuid({ error: "Pick a class" }),
  sectionId: z.uuid({ error: "Pick a section" }),
  subjectIds: z.array(z.uuid()),
  enrolledOn: civilRequired("Pick the enrollment date"),
});

export const admissionFormSchema = z.object({
  student: personalStepSchema,
  guardians: guardiansArraySchema,
  enrollment: enrollmentStepSchema,
  note: z.string().trim().max(2000),
});
export type AdmissionFormValues = z.infer<typeof admissionFormSchema>;

/** Normalize a free-text CNIC to wire form; `undefined` when blank. */
export function normalizeCnicInput(value: string): string | undefined {
  const digits = value.replace(/\D/g, "");
  return digits.length === 13 ? digits : undefined;
}

const emptyToUndefined = (value: string): string | undefined => {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

/**
 * Wizard values → validated wire args, minting every row id (UUIDv7). If no
 * phone is marked primary, the first captured phone becomes primary — the
 * admission aggregate always yields a callable primary contact.
 */
export function buildAdmitArgs(values: AdmissionFormValues): AdmitStudentArgs {
  const guardianStepParsed = guardiansStepSchema.parse({
    guardians: values.guardians,
  });
  const hasPrimaryPhone = guardianStepParsed.guardians.some((g) =>
    g.phones.some((p) => p.isPrimary),
  );
  let firstPhone = true;

  const args = {
    student: {
      id: newId(),
      full_name: values.student.fullName.trim(),
      father_name: emptyToUndefined(values.student.fatherName),
      gender: values.student.gender,
      date_of_birth: emptyToUndefined(values.student.dateOfBirth),
      b_form_cnic: normalizeCnicInput(values.student.bFormCnic),
      address: emptyToUndefined(values.student.address),
      city: emptyToUndefined(values.student.city),
      admission_date: values.student.admissionDate,
      emergency_notes: emptyToUndefined(values.student.emergencyNotes),
    },
    guardians: guardianStepParsed.guardians.map((guardian) => ({
      id: newId(),
      full_name: guardian.fullName.trim(),
      relationship: guardian.relationship,
      cnic: normalizeCnicInput(guardian.cnic),
      occupation: emptyToUndefined(guardian.occupation),
      is_primary: guardian.isPrimary,
      is_emergency_contact: guardian.isEmergencyContact,
      phones: guardian.phones.map((phone) => {
        const isFirst = firstPhone;
        firstPhone = false;
        return {
          id: newId(),
          phone: phone.phone,
          label: emptyToUndefined(phone.label),
          is_primary: hasPrimaryPhone ? phone.isPrimary : isFirst,
          sms_enabled: phone.smsEnabled,
        };
      }),
    })),
    enrollment: {
      id: newId(),
      class_id: values.enrollment.classId,
      section_id: values.enrollment.sectionId,
      batch_id: values.enrollment.batchId,
      enrolled_on: values.enrollment.enrolledOn,
    },
    subjects: values.enrollment.subjectIds.map((subjectId) => ({
      id: newId(),
      subject_id: subjectId,
    })),
    note: emptyToUndefined(values.note),
  };
  return AdmitStudentArgsSchema.parse(args);
}

/* -------------------------------------------------------------------------- *
 * Profile / guardian / phone edit form schemas (master.update payload source)
 * -------------------------------------------------------------------------- */

export const studentProfileFormSchema = z.object({
  fullName: name,
  fatherName: z.string().trim().max(200),
  gender: z.enum(GENDERS),
  dateOfBirth: civilOrEmpty,
  bFormCnic: cnicFormField,
  address: z.string().trim().max(2000),
  city: z.string().trim().max(200),
  emergencyNotes: z.string().trim().max(2000),
});
export type StudentProfileFormValues = z.infer<typeof studentProfileFormSchema>;

export const guardianEditFormSchema = guardianFormSchema.omit({
  phones: true,
  isPrimary: true,
});
export type GuardianEditFormValues = z.infer<typeof guardianEditFormSchema>;

/** Edit variant: blank phone = "keep the number on file". */
export const phoneEditFormSchema = z.object({
  phone: z
    .string()
    .refine((value) => value === "" || /^0\d{10}$/.test(value), {
      message: "Enter a valid 11-digit phone number (0300 1234567)",
    }),
  label: z.string().trim().max(200),
  smsEnabled: z.boolean(),
});
export type PhoneEditFormValues = z.infer<typeof phoneEditFormSchema>;

/** Dialog variant carrying the owning guardian ("" = household number). */
export const phoneOwnerFormSchema = phoneEditFormSchema.extend({
  guardianId: z.string(),
});
export type PhoneOwnerFormValues = z.infer<typeof phoneOwnerFormSchema>;

/* -------------------------------------------------------------------------- *
 * Server Action inputs (03 §10.2: online-only enrollment/state mutations)
 * -------------------------------------------------------------------------- */

export const changeEnrollmentSchema = z.object({
  studentId: z.uuid(),
  classId: z.uuid({ error: "Pick a class" }),
  sectionId: z.uuid({ error: "Pick a section" }),
  batchId: z.uuid({ error: "Pick a batch" }),
  effectiveOn: civilRequired("Pick the effective date"),
  /** `promote` terminates the old row as `promoted`, else `transferred`. */
  kind: z.enum(["transfer", "promote"]),
  reason: z.string().trim().max(200).optional(),
});
export type ChangeEnrollmentInput = z.infer<typeof changeEnrollmentSchema>;

export const deactivateStudentSchema = z.object({
  studentId: z.uuid(),
  reason: z.enum(WITHDRAW_REASONS),
  endedOn: civilRequired("Pick the leaving date"),
});
export type DeactivateStudentInput = z.infer<typeof deactivateStudentSchema>;

export const deleteStudentSchema = z.object({ studentId: z.uuid() });
export type DeleteStudentInput = z.infer<typeof deleteStudentSchema>;

export const addStudentNoteSchema = z.object({
  studentId: z.uuid(),
  body: longText,
  isPinned: z.boolean().optional(),
});
export type AddStudentNoteInput = z.infer<typeof addStudentNoteSchema>;

export const setPrimaryGuardianSchema = z.object({
  studentId: z.uuid(),
  guardianId: z.uuid(),
});
export type SetPrimaryGuardianInput = z.infer<typeof setPrimaryGuardianSchema>;

export const setPrimaryPhoneSchema = z.object({
  studentId: z.uuid(),
  phoneId: z.uuid(),
});
export type SetPrimaryPhoneInput = z.infer<typeof setPrimaryPhoneSchema>;
