import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";
import {
  blindIndex,
  encryptPii,
  normalizePhonePk,
} from "@/server/crypto/pii";
import { registerMasterTableConfig } from "@/server/services/sync/handlers/master-tables/registry";

/**
 * Students master tables (07 §3.3, 03 §10.2 "OB master.update (student/
 * guardian profile edits)"): `students`, `guardians`, `student_phones` —
 * offline-capable profile CRUD through the generic `master.create`/
 * `master.update` pair. Contribution file (registry.ts contract): registered
 * on import from `handlers/index.ts`.
 *
 * Deliberate exclusions:
 * - `students.status` — owned by the online state machine
 *   (`deactivateStudent`/`changeEnrollment` Server Actions, 07 §3.2).
 * - `admission_no`/`roll_no` — server-allocated (ADR-3), never client args.
 * - `is_primary` on guardians/phones — the partial uniques
 *   (`uq_guardians_student_primary`, `uq_student_phones_student_primary`)
 *   need an atomic demote+promote the generic per-row handler cannot
 *   express; switching primaries is the `setPrimaryGuardian`/
 *   `setPrimaryPhone` Server Action. Admission seeds primaries atomically in
 *   its own handler.
 * - `enrollments` — not a master table: every write path is either the
 *   admission aggregate or an online enrollment action (03 §10.2).
 * - `student_notes`/`student_documents` — category O (07 §3.3): online-only,
 *   no sync columns in the physical schema.
 *
 * PII fields use the `sensitive` seam: plaintext arrives on the wire (TLS),
 * `toColumns` derives ciphertext + blind index (+ display last-4 for
 * phones), and audits/conflicts only ever see the redacted form.
 */

const name = z.string().trim().min(1).max(200);
const shortText = z.string().trim().min(1).max(200);
const longText = z.string().trim().min(1).max(2000);

const civil = z
  .string()
  .refine(isValidCivilDate, "Expected a 'YYYY-MM-DD' civil date");

const cnic = z.string().regex(/^\d{13}$/, "CNIC / B-Form must be 13 digits");
const pkPhone = z
  .string()
  .regex(/^0\d{10}$/, "Expected a normalized 11-digit local phone");

/** Audit-safe CNIC representation: last 4 digits only. */
const redactCnic = (value: string): string => `•••••••••${value.slice(-4)}`;

registerMasterTableConfig("students", {
  delegate: "student",
  module: "students",
  entity: "student",
  createPermission: "students:create",
  updatePermission: "students:update",
  notFoundCode: "STU_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    full_name: { field: "fullName", schema: name, required: true },
    father_name: { field: "fatherName", schema: name },
    gender: {
      field: "gender",
      schema: z.enum(["male", "female", "other"]),
      required: true,
    },
    date_of_birth: { field: "dateOfBirth", schema: civil, civilDate: true },
    b_form_cnic: {
      field: "cnicHash",
      schema: cnic,
      sensitive: {
        toColumns: (value) => ({
          bFormEnc: encryptPii(value),
          cnicHash: blindIndex(value),
        }),
        redact: redactCnic,
      },
    },
    address: { field: "address", schema: longText },
    city: { field: "city", schema: shortText },
    admission_date: {
      field: "admissionDate",
      schema: civil,
      civilDate: true,
      createOnly: true,
    },
    emergency_notes: { field: "emergencyNotes", schema: longText },
  },
  uniqueBy: { columns: ["b_form_cnic"], code: "STU_DUPLICATE_CNIC" },
});

registerMasterTableConfig("guardians", {
  delegate: "guardian",
  module: "students",
  entity: "guardian",
  createPermission: "students:update",
  updatePermission: "students:update",
  notFoundCode: "STU_GUARDIAN_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    student_id: {
      field: "studentId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "student",
        notFoundCode: "STU_NOT_FOUND",
        label: "student",
      },
    },
    full_name: { field: "fullName", schema: name, required: true },
    relationship: {
      field: "relationship",
      schema: z.enum([
        "father",
        "mother",
        "brother",
        "sister",
        "grandparent",
        "uncle",
        "aunt",
        "other",
      ]),
      required: true,
    },
    cnic: {
      field: "cnicHash",
      schema: cnic,
      sensitive: {
        toColumns: (value) => ({
          cnicEnc: encryptPii(value),
          cnicHash: blindIndex(value),
        }),
        redact: redactCnic,
      },
    },
    occupation: { field: "occupation", schema: shortText },
    is_emergency_contact: {
      field: "isEmergencyContact",
      schema: z.boolean(),
    },
  },
});

registerMasterTableConfig("student_phones", {
  delegate: "studentPhone",
  module: "students",
  entity: "student_phone",
  createPermission: "students:update",
  updatePermission: "students:update",
  notFoundCode: "STU_PHONE_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    student_id: {
      field: "studentId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "student",
        notFoundCode: "STU_NOT_FOUND",
        label: "student",
      },
    },
    guardian_id: {
      field: "guardianId",
      schema: z.uuid(),
      references: {
        delegate: "guardian",
        notFoundCode: "STU_GUARDIAN_NOT_FOUND",
        label: "guardian",
      },
    },
    phone_e164: {
      field: "phoneHash",
      schema: pkPhone,
      required: true,
      sensitive: {
        toColumns: (value) => {
          const e164 = normalizePhonePk(value);
          return {
            phoneEnc: encryptPii(e164),
            phoneHash: blindIndex(e164),
            phoneLast4: e164.slice(-4),
          };
        },
        redact: (value) => `••••••${value.slice(-4)}`,
      },
    },
    label: { field: "label", schema: shortText },
    sms_enabled: { field: "smsEnabled", schema: z.boolean() },
  },
});
