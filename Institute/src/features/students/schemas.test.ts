import { describe, expect, it } from "vitest";

import { isUuid } from "@/lib/ids";
import {
  admissionFormSchema,
  AdmitStudentArgsSchema,
  admitEntityIds,
  buildAdmitArgs,
  guardiansArraySchema,
  normalizeCnicInput,
  personalStepSchema,
  phoneEditFormSchema,
  type AdmissionFormValues,
} from "@/features/students/schemas";

function formValues(): AdmissionFormValues {
  return {
    student: {
      fullName: "Ahmed Khan",
      fatherName: "Imran Khan",
      gender: "male",
      dateOfBirth: "2015-03-12",
      bFormCnic: "35202-1234567-1",
      address: "House 12, Street 3",
      city: "Lahore",
      admissionDate: "2026-07-26",
      emergencyNotes: "",
    },
    guardians: [
      {
        fullName: "Imran Khan",
        relationship: "father",
        cnic: "",
        occupation: "Shopkeeper",
        isPrimary: true,
        isEmergencyContact: true,
        phones: [
          { phone: "03001234567", label: "Father", isPrimary: false, smsEnabled: true },
          { phone: "03217654321", label: "", isPrimary: false, smsEnabled: false },
        ],
      },
    ],
    enrollment: {
      batchId: "0198c100-0000-7000-8000-000000000001",
      classId: "0198c100-0000-7000-8000-000000000002",
      sectionId: "0198c100-0000-7000-8000-000000000003",
      subjectIds: ["0198c100-0000-7000-8000-000000000004"],
      enrolledOn: "2026-07-26",
    },
    note: "  Sibling of an existing student.  ",
  };
}

describe("buildAdmitArgs", () => {
  it("builds validated wire args, minting distinct UUIDv7 ids", () => {
    const args = buildAdmitArgs(formValues());
    expect(isUuid(args.student.id)).toBe(true);
    expect(isUuid(args.enrollment.id)).toBe(true);
    const ids = admitEntityIds(args);
    expect(new Set(ids).size).toBe(ids.length);
    // student + enrollment + 1 guardian + 2 phones + 1 subject row
    expect(ids).toHaveLength(6);
  });

  it("normalizes CNIC to 13 bare digits and empty strings to undefined", () => {
    const args = buildAdmitArgs(formValues());
    expect(args.student.b_form_cnic).toBe("3520212345671");
    expect(args.student.emergency_notes).toBeUndefined();
    expect(args.guardians[0]?.cnic).toBeUndefined();
    expect(args.note).toBe("Sibling of an existing student.");
  });

  it("promotes the first phone to primary when none was marked", () => {
    const args = buildAdmitArgs(formValues());
    const phones = args.guardians[0]?.phones ?? [];
    expect(phones[0]?.is_primary).toBe(true);
    expect(phones[1]?.is_primary).toBe(false);
  });

  it("respects an explicit primary phone", () => {
    const values = formValues();
    values.guardians[0]!.phones[1]!.isPrimary = true;
    const args = buildAdmitArgs(values);
    const phones = args.guardians[0]?.phones ?? [];
    expect(phones[0]?.is_primary).toBe(false);
    expect(phones[1]?.is_primary).toBe(true);
  });
});

describe("AdmitStudentArgsSchema", () => {
  it("rejects zero or two primary guardians", () => {
    const base = buildAdmitArgs(formValues());
    const none = {
      ...base,
      guardians: base.guardians.map((g) => ({ ...g, is_primary: false })),
    };
    expect(AdmitStudentArgsSchema.safeParse(none).success).toBe(false);

    const two = {
      ...base,
      guardians: [
        base.guardians[0]!,
        { ...base.guardians[0]!, id: "0198c100-0000-7000-8000-0000000000aa" },
      ],
    };
    expect(AdmitStudentArgsSchema.safeParse(two).success).toBe(false);
  });

  it("rejects duplicate subject picks and malformed CNICs/phones", () => {
    const base = buildAdmitArgs(formValues());
    const dupSubjects = {
      ...base,
      subjects: [
        { id: "0198c100-0000-7000-8000-0000000000ab", subject_id: base.subjects[0]!.subject_id },
        { id: "0198c100-0000-7000-8000-0000000000ac", subject_id: base.subjects[0]!.subject_id },
      ],
    };
    expect(AdmitStudentArgsSchema.safeParse(dupSubjects).success).toBe(false);

    const badCnic = {
      ...base,
      student: { ...base.student, b_form_cnic: "12345" },
    };
    expect(AdmitStudentArgsSchema.safeParse(badCnic).success).toBe(false);
  });
});

describe("step sub-schemas", () => {
  it("personal step accepts blank optionals but validates the CNIC shape", () => {
    const values = formValues();
    expect(personalStepSchema.safeParse(values.student).success).toBe(true);
    expect(
      personalStepSchema.safeParse({ ...values.student, bFormCnic: "12-34" }).success,
    ).toBe(false);
    expect(
      personalStepSchema.safeParse({ ...values.student, dateOfBirth: "" }).success,
    ).toBe(true);
  });

  it("guardians step demands exactly one primary and at least one phone", () => {
    const guardian = formValues().guardians[0]!;
    expect(guardiansArraySchema.safeParse([guardian]).success).toBe(true);
    expect(
      guardiansArraySchema.safeParse([{ ...guardian, isPrimary: false }]).success,
    ).toBe(false);
    expect(
      guardiansArraySchema.safeParse([{ ...guardian, phones: [] }]).success,
    ).toBe(false);
  });

  it("master form schema keeps the cross-guardian rules", () => {
    const values = formValues();
    values.guardians[0]!.isPrimary = false;
    expect(admissionFormSchema.safeParse(values).success).toBe(false);
  });
});

describe("edit-form helpers", () => {
  it("normalizeCnicInput strips separators; blank means unchanged", () => {
    expect(normalizeCnicInput("35202-1234567-1")).toBe("3520212345671");
    expect(normalizeCnicInput("   ")).toBeUndefined();
    expect(normalizeCnicInput("123")).toBeUndefined();
  });

  it("phone edit schema allows blank (keep) but rejects malformed numbers", () => {
    expect(
      phoneEditFormSchema.safeParse({ phone: "", label: "", smsEnabled: true }).success,
    ).toBe(true);
    expect(
      phoneEditFormSchema.safeParse({ phone: "12345", label: "", smsEnabled: true })
        .success,
    ).toBe(false);
  });
});
