import { beforeEach, describe, expect, it } from "vitest";

import { getSyncState } from "@/offline/db";
import { enqueueMutation } from "@/offline/outbox";
import {
  createTestDb,
  seedRegisteredDevice,
  seedSession,
  T0,
} from "@/offline/test-kit";

// Side-effect registration (mutation type, master whitelist, ack applier).
import {
  applyAdmitAck,
  enqueueStudentsMasterUpdate,
  PROVISIONAL_NO_KEY,
} from "@/features/students/mutations.offline";
import {
  admitEntityIds,
  buildAdmitArgs,
  STUDENTS_ADMIT,
  type AdmissionFormValues,
  type AdmitStudentArgs,
} from "@/features/students/schemas";

function formValues(): AdmissionFormValues {
  return {
    student: {
      fullName: "Zainab Malik",
      fatherName: "Tariq Malik",
      gender: "female",
      dateOfBirth: "2014-11-02",
      bFormCnic: "3520298765432",
      address: "",
      city: "Lahore",
      admissionDate: "2026-07-26",
      emergencyNotes: "",
    },
    guardians: [
      {
        fullName: "Tariq Malik",
        relationship: "father",
        cnic: "3520211112223",
        occupation: "",
        isPrimary: true,
        isEmergencyContact: true,
        phones: [
          { phone: "03001234567", label: "Father", isPrimary: true, smsEnabled: true },
        ],
      },
    ],
    enrollment: {
      batchId: "0198c200-0000-7000-8000-000000000001",
      classId: "0198c200-0000-7000-8000-000000000002",
      sectionId: "0198c200-0000-7000-8000-000000000003",
      subjectIds: ["0198c200-0000-7000-8000-000000000004"],
      enrolledOn: "2026-07-26",
    },
    note: "",
  };
}

describe("students.admit optimistic apply", () => {
  let db: ReturnType<typeof createTestDb>;
  let args: AdmitStudentArgs;
  let hlc: string;
  let mutationId: number;

  beforeEach(async () => {
    db = createTestDb();
    await seedRegisteredDevice(db);
    await seedSession(db);
    args = buildAdmitArgs(formValues());
    const enqueued = await enqueueMutation(db, {
      type: STUDENTS_ADMIT,
      args,
      entityIds: admitEntityIds(args),
      now: () => T0,
    });
    hlc = enqueued.hlc;
    mutationId = enqueued.mutationId;
  });

  it("writes _pending mirror rows with a provisional admission ref", async () => {
    const student = await db.students.get(args.student.id);
    expect(student).toMatchObject({
      full_name: "Zainab Malik",
      admission_no: null,
      status: "active",
      _pending: true,
      _hlc: hlc,
    });
    expect(student?.[PROVISIONAL_NO_KEY]).toBe("PRV-K7QX-000001");
    expect(await getSyncState(db, "localReceiptSeq")).toBe(1);

    const enrollment = await db.enrollments.get(args.enrollment.id);
    expect(enrollment).toMatchObject({ roll_no: null, status: "active", _pending: true });
    expect(await db.guardians.get(args.guardians[0]!.id)).toMatchObject({
      is_primary: true,
      _pending: true,
    });
    expect(await db.student_subjects.get(args.subjects[0]!.id)).toMatchObject({
      subject_id: args.subjects[0]!.subject_id,
    });
  });

  it("NEVER mirrors plaintext PII — only display-safe derivatives", async () => {
    const student = await db.students.get(args.student.id);
    expect(student).not.toHaveProperty("b_form_cnic");
    const guardian = await db.guardians.get(args.guardians[0]!.id);
    expect(guardian).not.toHaveProperty("cnic");
    const phone = await db.student_phones.get(args.guardians[0]!.phones[0]!.id);
    expect(phone).not.toHaveProperty("phone_e164");
    expect(phone).not.toHaveProperty("phone");
    expect(phone?.["phone_last4"]).toBe("4567");
    // …while the outbox args (the wire payload) keep the full values.
    const entry = await db.outbox.get(mutationId);
    expect((entry?.args as AdmitStudentArgs).student.b_form_cnic).toBe(
      "3520298765432",
    );
  });

  it("ack applier swaps the provisional ref for admission_no + roll_no", async () => {
    const entry = await db.outbox.get(mutationId);
    expect(entry).toBeDefined();
    await applyAdmitAck(db, entry!, {
      mutationId,
      status: "applied",
      effects: { admissionNo: "ADM-000042", rollNo: "07", rowVersions: [] },
    });

    const student = await db.students.get(args.student.id);
    expect(student?.["admission_no"]).toBe("ADM-000042");
    expect(student?.[PROVISIONAL_NO_KEY]).toBeUndefined();
    expect(student?._pending).toBeUndefined();
    expect(student?._hlc).toBeUndefined();

    const enrollment = await db.enrollments.get(args.enrollment.id);
    expect(enrollment?.["roll_no"]).toBe("07");
    expect(enrollment?._pending).toBeUndefined();
    expect((await db.guardians.get(args.guardians[0]!.id))?._pending).toBeUndefined();
    expect(
      (await db.student_phones.get(args.guardians[0]!.phones[0]!.id))?._pending,
    ).toBeUndefined();
  });

  it("leaves rows re-marked by a NEWER local edit pending (their ack clears)", async () => {
    const newerHlc = "9999999999999-0001-K7QX";
    await db.students.update(args.student.id, { _hlc: newerHlc });
    const entry = await db.outbox.get(mutationId);
    await applyAdmitAck(db, entry!, {
      mutationId,
      status: "applied",
      effects: { admissionNo: "ADM-000042", rollNo: "07" },
    });
    const student = await db.students.get(args.student.id);
    expect(student?._pending).toBe(true); // untouched
    expect(student?.["admission_no"]).toBe(null);
  });
});

describe("PII-redacted master.update enqueuer", () => {
  it("mirrors non-sensitive fields only; args keep the plaintext", async () => {
    const db = createTestDb();
    await seedRegisteredDevice(db);
    await seedSession(db);
    const studentId = "0198c200-0000-7000-8000-0000000000f1";
    await db.students.put({
      id: studentId,
      full_name: "Old Name",
      version: 3,
    });

    const enqueued = await enqueueStudentsMasterUpdate(db, {
      table: "students",
      id: studentId,
      baseVersion: 3,
      changedFields: { full_name: "New Name", b_form_cnic: "3520200000001" },
    });

    const row = await db.students.get(studentId);
    expect(row?.["full_name"]).toBe("New Name");
    expect(row).not.toHaveProperty("b_form_cnic");
    expect(row?._pending).toBe(true);
    expect(row?._hlc).toBe(enqueued.hlc);

    const entry = await db.outbox.get(enqueued.mutationId);
    expect(
      (entry?.args as { changedFields: Record<string, unknown> }).changedFields[
        "b_form_cnic"
      ],
    ).toBe("3520200000001");
  });
});
