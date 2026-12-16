import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";
import { blindIndex, encryptPii, normalizeCnic } from "@/server/crypto/pii";
import { registerMasterTableConfig } from "@/server/services/sync/handlers/master-tables/registry";

/**
 * Teachers-module master tables (07 §4; 03 §10.2 OB rows): `teachers`,
 * `teacher_qualifications`, `teacher_performance_notes`,
 * `teacher_salary_revisions`. CONTRIBUTION file (see registry.ts) —
 * side-effect-imported from `handlers/index.ts`.
 *
 * ## The salary gate (07 §4.3, BINDING)
 *
 * `teachers.monthly_salary_paisa` is deliberately ABSENT from the `teachers`
 * field whitelist: salary edits are online-only Server Actions
 * (`reviseSalary` in `features/teachers/actions.ts`, which appends the
 * `teacher_salary_revisions` history row and moves the teacher's current
 * salary in ONE transaction). A `master.update` carrying the salary column
 * dead-letters deterministically with `VAL_FIELD_NOT_WHITELISTED`.
 * `teacher_salary_revisions` is registered append-only (every field
 * `createOnly`) under the admin-only `teachers:update` permission (ADR-5
 * row 3 — teacher/receptionist hold `teachers:read` at most); the module's
 * UI never enqueues it (the client whitelist in
 * `features/teachers/mutations.offline.ts` deliberately omits it) because
 * only the Server Action keeps history + current salary consistent.
 *
 * Also server-owned on `teachers` and therefore absent: `employee_no`
 * (ADR-3 allocation), `employment_status` (SA lifecycle transitions),
 * `user_id` (login provisioning), `photo_file_id` (uploads, sync §10).
 */

const name = z.string().trim().min(1).max(200);

const civil = z
  .string()
  .refine(
    (value: string): boolean => isValidCivilDate(value),
    "Expected a 'YYYY-MM-DD' civil date",
  );

/** MoneyInput transport: integer paisa as a decimal string → JS number. */
const paisaString = z
  .string()
  .regex(/^\d{1,15}$/, "Expected integer paisa as a decimal string")
  .transform(Number);

/** Accepts `#####-#######-#` or 13 bare digits; parses to the digit form. */
const cnicSchema = z
  .string()
  .trim()
  .transform((value) => normalizeCnic(value))
  .refine((digits) => /^\d{13}$/.test(digits), "Expected a 13-digit CNIC")
  .nullable();

/** 04 §5/§6.7 display rule: `•••••-•••••••-3` (last digit only). */
export function maskCnic(digits: string | null): string | null {
  if (digits === null || digits.length === 0) return null;
  return `•••••-•••••••-${digits.slice(-1)}`;
}

registerMasterTableConfig("teachers", {
  delegate: "teacher",
  module: "teachers",
  entity: "teacher",
  createPermission: "teachers:create",
  updatePermission: "teachers:update",
  notFoundCode: "TCH_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    full_name: { field: "fullName", schema: name, required: true },
    gender: {
      field: "gender",
      schema: z.enum(["male", "female", "other"]),
      required: true,
    },
    joining_date: {
      field: "joiningDate",
      schema: civil,
      civilDate: true,
      required: true,
    },
    phone_e164: {
      field: "phoneE164",
      schema: z
        .string()
        .regex(/^\+92\d{9,11}$/, "Expected an E.164 +92 phone number")
        .nullable(),
    },
    address: { field: "address", schema: z.string().trim().max(500).nullable() },
    experience_years: {
      field: "experienceYears",
      schema: z.int().min(0).max(80).nullable(),
    },
    // Sensitive-at-rest (04 §6.7): plaintext travels over TLS only; at rest
    // it becomes the AES-GCM envelope + blind index, and audit payloads /
    // conflict archives only ever see the masked form.
    cnic: {
      field: "cnicHash",
      schema: cnicSchema,
      sensitive: {
        toColumns: (value) =>
          value === null || value === ""
            ? { cnicEnc: null, cnicHash: null }
            : { cnicEnc: encryptPii(value), cnicHash: blindIndex(value) },
        redact: (value) => maskCnic(value === "" ? null : value),
      },
    },
  },
  uniqueBy: { columns: ["cnic"], code: "TCH_DUPLICATE_CNIC" },
});

registerMasterTableConfig("teacher_qualifications", {
  delegate: "teacherQualification",
  module: "teachers",
  entity: "qualification",
  // Qualification rows are facets of the teacher profile → profile edit
  // permission for both verbs (admin-only, ADR-5 row 3).
  createPermission: "teachers:update",
  updatePermission: "teachers:update",
  notFoundCode: "TCH_QUALIFICATION_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    teacher_id: {
      field: "teacherId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "teacher",
        notFoundCode: "TCH_NOT_FOUND",
        label: "teacher",
      },
    },
    degree: { field: "degree", schema: name, required: true },
    institution: {
      field: "institution",
      schema: z.string().trim().max(200).nullable(),
    },
    year_completed: {
      field: "yearCompleted",
      schema: z.int().min(1900).max(2100).nullable(),
    },
    grade: { field: "grade", schema: z.string().trim().max(50).nullable() },
  },
});

registerMasterTableConfig("teacher_performance_notes", {
  delegate: "teacherPerformanceNote",
  module: "teachers",
  entity: "performance_note",
  // Admin-only visibility AND writes (07 §4.3): teachers:update is held by
  // no role but admin.
  createPermission: "teachers:update",
  updatePermission: "teachers:update",
  notFoundCode: "TCH_NOTE_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    teacher_id: {
      field: "teacherId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "teacher",
        notFoundCode: "TCH_NOT_FOUND",
        label: "teacher",
      },
    },
    body: { field: "body", schema: z.string().trim().min(1).max(2000), required: true },
    rating: { field: "rating", schema: z.int().min(1).max(5).nullable() },
  },
});

registerMasterTableConfig("teacher_salary_revisions", {
  delegate: "teacherSalaryRevision",
  module: "teachers",
  entity: "salary_revision",
  // Admin-gated salary fields (ADR-5 row 3: only admin holds teachers:*
  // writes). Append-only: every field is createOnly, so master.update is
  // structurally impossible (VAL_FIELD_IMMUTABLE).
  createPermission: "teachers:update",
  updatePermission: "teachers:update",
  notFoundCode: "TCH_SALARY_REVISION_NOT_FOUND",
  hasFieldHlc: false,
  softDelete: false, // append-only — no deleted_at column

  fields: {
    teacher_id: {
      field: "teacherId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "teacher",
        notFoundCode: "TCH_NOT_FOUND",
        label: "teacher",
      },
    },
    effective_from: {
      field: "effectiveFrom",
      schema: civil,
      civilDate: true,
      createOnly: true,
      required: true,
    },
    monthly_salary_paisa: {
      field: "monthlySalaryPaisa",
      schema: paisaString,
      createOnly: true,
      required: true,
    },
    reason: {
      field: "reason",
      schema: z.string().trim().max(500).nullable(),
      createOnly: true,
    },
    // NOT NULL approver column: the wire must name the approving admin —
    // the rebase re-verifies the pusher holds the admin-only permission
    // above, and `created_by` independently records the actor.
    approved_by: {
      field: "approvedBy",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "user",
        notFoundCode: "TCH_APPROVER_NOT_FOUND",
        label: "approving user",
      },
    },
  },
  uniqueBy: {
    columns: ["teacher_id", "effective_from"],
    code: "TCH_SALARY_REVISION_EXISTS",
  },
});
