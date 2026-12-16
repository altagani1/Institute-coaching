import type { Transaction } from "dexie";

import {
  formatProvisionalNo,
  MUTATION_TYPES,
  type HlcString,
} from "@/lib/sync-protocol";
import type { MirrorRow, OfflineDb, SyncStateRow } from "@/offline/db";
import {
  getSyncClient,
  registerAckApplier,
  registerMasterTable,
  registerMutation,
  type AckedPushResult,
  type EnqueuedMutation,
  type MasterCreateArgs,
  type MasterUpdateArgs,
  type OptimisticContext,
} from "@/offline/register";
import {
  admitEntityIds,
  AdmitStudentArgsSchema,
  buildAdmitArgs,
  STUDENTS_ADMIT,
  STUDENTS_ADMIT_OP_SCHEMA,
  type AdmissionFormValues,
  type AdmitStudentArgs,
} from "@/features/students/schemas";

/**
 * Students offline contributions (07 §3.5): the `students.admit` aggregate
 * mutation, the master-table whitelist entries for profile CRUD, the ack
 * applier that hot-swaps provisional refs for official `admission_no`/
 * `roll_no`, and the typed enqueuers every screen writes through — the
 * single write path even when online (05 §5.2).
 *
 * PII rule for the local mirror (07 §3.5 / 05 §10): plaintext CNIC and phone
 * numbers NEVER enter Dexie. Optimistic rows carry only display-safe
 * derivatives (`phone_last4`); canonical pulled rows carry ciphertext
 * columns (`*_enc`). Plaintext exists client-side ONLY inside outbox `args`
 * (the wire payload), which the at-rest crypto seam (05 §10, stage-later)
 * will cover.
 */

/* -------------------------------------------------------------------------- *
 * Master-table whitelist (server counterpart: master-tables/students.ts)
 * -------------------------------------------------------------------------- */

registerMasterTable("students");
registerMasterTable("guardians");
registerMasterTable("student_phones");

/** Wire fields whose plaintext must not be mirrored, per table. */
const SENSITIVE_WIRE_FIELDS: Record<string, ReadonlySet<string>> = {
  students: new Set(["b_form_cnic"]),
  guardians: new Set(["cnic"]),
  student_phones: new Set(["phone_e164"]),
};

/** Drop sensitive plaintext; derive display-safe columns (phone last-4). */
function toMirrorFields(
  table: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const sensitive = SENSITIVE_WIRE_FIELDS[table] ?? new Set<string>();
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!sensitive.has(key)) safe[key] = value;
  }
  const phone = data["phone_e164"];
  if (table === "student_phones" && typeof phone === "string") {
    safe["phone_last4"] = phone.slice(-4);
  }
  return safe;
}

/** The entry's HLC — written to `sync_state.hlcState` just before the
 * optimistic callback runs (outbox.ts), so it is readable in-transaction. */
async function currentEntryHlc(tx: Transaction): Promise<HlcString | undefined> {
  const row = (await tx.table<SyncStateRow, string>("sync_state").get("hlcState")) as
    | Extract<SyncStateRow, { key: "hlcState" }>
    | undefined;
  return row?.value;
}

/* -------------------------------------------------------------------------- *
 * students.admit — registration
 * -------------------------------------------------------------------------- */

/** Local marker key for the provisional admission ref (sync-decision §6). */
export const PROVISIONAL_NO_KEY = "_provisional_no";

async function nextProvisionalNo(tx: Transaction): Promise<string | undefined> {
  const state = tx.table<SyncStateRow, string>("sync_state");
  const codeRow = (await state.get("deviceCode")) as
    | Extract<SyncStateRow, { key: "deviceCode" }>
    | undefined;
  if (codeRow === undefined) return undefined;
  const seqRow = (await state.get("localReceiptSeq")) as
    | Extract<SyncStateRow, { key: "localReceiptSeq" }>
    | undefined;
  const seq = (seqRow?.value ?? 0) + 1;
  await state.put({ key: "localReceiptSeq", value: seq });
  return formatProvisionalNo(codeRow.value, seq);
}

async function applyAdmitOptimistic(
  tx: Transaction,
  args: AdmitStudentArgs,
  ctx: OptimisticContext,
): Promise<void> {
  const provisionalNo = await nextProvisionalNo(tx);
  const marker = { _pending: true, _hlc: ctx.hlc };

  await tx.table<MirrorRow, string>("students").put({
    id: args.student.id,
    admission_no: null,
    full_name: args.student.full_name,
    father_name: args.student.father_name ?? null,
    gender: args.student.gender,
    date_of_birth: args.student.date_of_birth ?? null,
    address: args.student.address ?? null,
    city: args.student.city ?? null,
    admission_date: args.student.admission_date,
    status: "active",
    emergency_notes: args.student.emergency_notes ?? null,
    ...(provisionalNo === undefined
      ? {}
      : { [PROVISIONAL_NO_KEY]: provisionalNo }),
    ...marker,
  });

  const guardians = tx.table<MirrorRow, string>("guardians");
  const phones = tx.table<MirrorRow, string>("student_phones");
  for (const guardian of args.guardians) {
    await guardians.put({
      id: guardian.id,
      student_id: args.student.id,
      full_name: guardian.full_name,
      relationship: guardian.relationship,
      occupation: guardian.occupation ?? null,
      is_primary: guardian.is_primary,
      is_emergency_contact: guardian.is_emergency_contact,
      ...marker,
    });
    for (const phone of guardian.phones) {
      await phones.put({
        id: phone.id,
        student_id: args.student.id,
        guardian_id: guardian.id,
        phone_last4: phone.phone.slice(-4),
        label: phone.label ?? null,
        is_primary: phone.is_primary,
        sms_enabled: phone.sms_enabled,
        ...marker,
      });
    }
  }

  await tx.table<MirrorRow, string>("enrollments").put({
    id: args.enrollment.id,
    student_id: args.student.id,
    class_id: args.enrollment.class_id,
    section_id: args.enrollment.section_id,
    batch_id: args.enrollment.batch_id,
    roll_no: null,
    status: "active",
    enrolled_on: args.enrollment.enrolled_on,
    ...marker,
  });

  const studentSubjects = tx.table<MirrorRow, string>("student_subjects");
  for (const subject of args.subjects) {
    await studentSubjects.put({
      id: subject.id,
      enrollment_id: args.enrollment.id,
      subject_id: subject.subject_id,
      ...marker,
    });
  }
}

registerMutation<AdmitStudentArgs>({
  type: STUDENTS_ADMIT,
  opSchema: STUDENTS_ADMIT_OP_SCHEMA,
  argsSchema: AdmitStudentArgsSchema,
  optimisticApply: applyAdmitOptimistic,
});

/* -------------------------------------------------------------------------- *
 * students.admit — ack applier (effects → mirror hot-swap, 05 §4.5)
 * -------------------------------------------------------------------------- */

function clearMarker(row: MirrorRow, entryHlc: string): boolean {
  // A newer local edit re-marked the row; its own ack clears it.
  if (row._hlc !== undefined && row._hlc !== entryHlc) return false;
  delete row._pending;
  delete row._hlc;
  return true;
}

export async function applyAdmitAck(
  db: OfflineDb,
  entry: { args: unknown; hlc: string },
  result: AckedPushResult,
): Promise<void> {
  const parsed = AdmitStudentArgsSchema.safeParse(entry.args);
  if (!parsed.success) return;
  const args = parsed.data;
  const effects = result.effects ?? {};
  const admissionNo =
    typeof effects["admissionNo"] === "string" ? effects["admissionNo"] : undefined;
  const rollNo =
    typeof effects["rollNo"] === "string" ? effects["rollNo"] : undefined;

  await db.transaction(
    "rw",
    [db.students, db.guardians, db.student_phones, db.enrollments, db.student_subjects],
    async () => {
      await db.students
        .where(":id")
        .equals(args.student.id)
        .modify((row: MirrorRow) => {
          if (!clearMarker(row, entry.hlc)) return;
          if (admissionNo !== undefined) row["admission_no"] = admissionNo;
          delete row[PROVISIONAL_NO_KEY];
        });
      await db.enrollments
        .where(":id")
        .equals(args.enrollment.id)
        .modify((row: MirrorRow) => {
          if (!clearMarker(row, entry.hlc)) return;
          if (rollNo !== undefined) row["roll_no"] = rollNo;
        });
      const guardianIds = args.guardians.map((g) => g.id);
      const phoneIds = args.guardians.flatMap((g) => g.phones.map((p) => p.id));
      const subjectRowIds = args.subjects.map((s) => s.id);
      for (const [table, ids] of [
        [db.guardians, guardianIds],
        [db.student_phones, phoneIds],
        [db.student_subjects, subjectRowIds],
      ] as const) {
        if (ids.length === 0) continue;
        await table
          .where(":id")
          .anyOf(ids)
          .modify((row: MirrorRow) => {
            clearMarker(row, entry.hlc);
          });
      }
    },
  );
}

registerAckApplier(STUDENTS_ADMIT, applyAdmitAck);

/* -------------------------------------------------------------------------- *
 * Typed enqueuers — the single write path (05 §5.2)
 * -------------------------------------------------------------------------- */

export interface AdmittedStudent {
  studentId: string;
  enrollmentId: string;
  /** `PRV-{deviceCode}-{seq}` display alias until the ack lands. */
  provisionalNo: string | undefined;
  mutation: EnqueuedMutation;
}

/** Admission wizard submit: one aggregate mutation (06 §5.4 step 4). */
export async function enqueueAdmitStudent(
  db: OfflineDb,
  values: AdmissionFormValues,
): Promise<AdmittedStudent> {
  const args = buildAdmitArgs(values);
  const mutation = await getSyncClient(db).enqueue({
    type: STUDENTS_ADMIT,
    args,
    entityIds: admitEntityIds(args),
  });
  const studentRow = await db.students.get(args.student.id);
  const provisional = studentRow?.[PROVISIONAL_NO_KEY];
  return {
    studentId: args.student.id,
    enrollmentId: args.enrollment.id,
    provisionalNo: typeof provisional === "string" ? provisional : undefined,
    mutation,
  };
}

type MasterMirrorTable = keyof typeof SENSITIVE_WIRE_FIELDS;

/** `master.create` with a PII-redacted optimistic mirror row. */
export async function enqueueStudentsMasterCreate(
  db: OfflineDb,
  input: { table: MasterMirrorTable; id: string; data: Record<string, unknown> },
): Promise<EnqueuedMutation> {
  const args: MasterCreateArgs = {
    table: input.table,
    id: input.id,
    data: input.data,
  };
  return getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterCreate,
    args,
    entityIds: [input.id],
    optimistic: async (tx) => {
      const hlc = await currentEntryHlc(tx);
      await tx.table<MirrorRow, string>(input.table).put({
        ...toMirrorFields(input.table, input.data),
        id: input.id,
        _pending: true,
        ...(hlc === undefined ? {} : { _hlc: hlc }),
      });
    },
  });
}

/** `master.update` with a PII-redacted optimistic merge. */
export async function enqueueStudentsMasterUpdate(
  db: OfflineDb,
  input: {
    table: MasterMirrorTable;
    id: string;
    baseVersion: number;
    changedFields: Record<string, unknown>;
  },
): Promise<EnqueuedMutation> {
  const args: MasterUpdateArgs = {
    table: input.table,
    id: input.id,
    baseVersion: input.baseVersion,
    changedFields: input.changedFields,
  };
  return getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterUpdate,
    args,
    entityIds: [input.id],
    optimistic: async (tx) => {
      const hlc = await currentEntryHlc(tx);
      const table = tx.table<MirrorRow, string>(input.table);
      const existing = await table.get(input.id);
      await table.put({
        ...(existing ?? { id: input.id }),
        ...toMirrorFields(input.table, input.changedFields),
        id: input.id,
        _pending: true,
        ...(hlc === undefined ? {} : { _hlc: hlc }),
      });
    },
  });
}
