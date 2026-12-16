import type { CivilDate } from "@/lib/dates";
import type { TenantContext } from "@/server/db/tenant";
import type { ReportSection, TabularReport } from "@/server/exports/tabular";
import {
  assertRange,
  civilLabel,
  civilToDbDate,
  dbDateToCivil,
  groupLabel,
  notFound,
  withReportRead,
} from "@/server/services/reports/shared";

/**
 * Student-shaped report resolvers (08 §7.2 `students-roster` / `admissions`,
 * 03 §10.2 `student-profile` / `admissions-register`). Plain tenant queries;
 * PII discipline: encrypted columns (CNIC, phone numbers) never appear in
 * exports — only the non-sensitive profile fields (04 §5 masking stance).
 */

export interface StudentsRosterParams {
  batchId?: string | undefined;
  classId?: string | undefined;
  sectionId?: string | undefined;
  status?: "active" | "inactive" | "alumni" | undefined;
}

export async function resolveStudentsRoster(
  ctx: TenantContext,
  params: StudentsRosterParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const enrollments = await tx.enrollment.findMany({
      where: {
        status: "active",
        ...(params.classId !== undefined ? { classId: params.classId } : {}),
        ...(params.sectionId !== undefined
          ? { sectionId: params.sectionId }
          : {}),
        ...(params.batchId !== undefined ? { batchId: params.batchId } : {}),
        student: {
          deletedAt: null,
          ...(params.status !== undefined ? { status: params.status } : {}),
        },
      },
      select: {
        rollNo: true,
        student: {
          select: {
            admissionNo: true,
            fullName: true,
            fatherName: true,
            gender: true,
            status: true,
            admissionDate: true,
            city: true,
          },
        },
        class: { select: { name: true, levelOrder: true } },
        section: { select: { name: true } },
        batch: { select: { name: true } },
      },
    });

    enrollments.sort(
      (a, b) =>
        a.class.levelOrder - b.class.levelOrder ||
        a.section.name.localeCompare(b.section.name) ||
        (a.rollNo ?? "").localeCompare(b.rollNo ?? "", undefined, {
          numeric: true,
        }),
    );

    return {
      key: "students-roster",
      title: "Student roster",
      subtitle: `${enrollments.length} student(s)`,
      sections: [
        {
          columns: [
            { header: "Adm. No", width: 12 },
            { header: "Student", width: 26 },
            { header: "Father", width: 26 },
            { header: "Gender", width: 9 },
            { header: "Class", width: 12 },
            { header: "Roll", width: 7 },
            { header: "Batch", width: 10 },
            { header: "Status", width: 9 },
            { header: "Admitted", kind: "date" },
            { header: "City", width: 14 },
          ],
          rows: enrollments.map((row) => [
            row.student.admissionNo ?? "—",
            row.student.fullName,
            row.student.fatherName ?? "",
            row.student.gender,
            groupLabel(row.class.name, row.section.name),
            row.rollNo ?? "",
            row.batch.name,
            row.student.status,
            dbDateToCivil(row.student.admissionDate),
            row.student.city ?? "",
          ]),
        },
      ],
    };
  });
}

export interface StudentProfileParams {
  studentId: string;
}

export async function resolveStudentProfile(
  ctx: TenantContext,
  params: StudentProfileParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const student = await tx.student.findFirst({
      where: { id: params.studentId },
      select: {
        admissionNo: true,
        fullName: true,
        fatherName: true,
        gender: true,
        dateOfBirth: true,
        address: true,
        city: true,
        admissionDate: true,
        status: true,
        guardians: {
          where: { deletedAt: null },
          select: {
            fullName: true,
            relationship: true,
            occupation: true,
            isPrimary: true,
            isEmergencyContact: true,
          },
          orderBy: { isPrimary: "desc" },
        },
        enrollments: {
          where: { deletedAt: null },
          select: {
            rollNo: true,
            status: true,
            enrolledOn: true,
            endedOn: true,
            class: { select: { name: true } },
            section: { select: { name: true } },
            batch: { select: { name: true } },
            studentSubjects: {
              where: { deletedAt: null },
              select: { subject: { select: { name: true, code: true } } },
            },
          },
          orderBy: { enrolledOn: "desc" },
        },
      },
    });
    if (student === null) throw notFound("Student not found.");

    const active = student.enrollments.find((e) => e.status === "active");

    const guardians: ReportSection = {
      heading: "Guardians",
      columns: [
        { header: "Name", width: 26 },
        { header: "Relationship", width: 14 },
        { header: "Occupation", width: 20 },
        { header: "Primary", width: 8 },
        { header: "Emergency contact", width: 10 },
      ],
      rows: student.guardians.map((guardian) => [
        guardian.fullName,
        guardian.relationship,
        guardian.occupation ?? "",
        guardian.isPrimary ? "Yes" : "",
        guardian.isEmergencyContact ? "Yes" : "",
      ]),
    };

    const enrollments: ReportSection = {
      heading: "Enrollment history",
      columns: [
        { header: "Class", width: 14 },
        { header: "Batch", width: 12 },
        { header: "Roll", width: 8 },
        { header: "Status", width: 12 },
        { header: "From", kind: "date" },
        { header: "To", kind: "date" },
        { header: "Subjects", width: 34 },
      ],
      rows: student.enrollments.map((enrollment) => [
        groupLabel(enrollment.class.name, enrollment.section.name),
        enrollment.batch.name,
        enrollment.rollNo ?? "",
        enrollment.status,
        dbDateToCivil(enrollment.enrolledOn),
        enrollment.endedOn === null ? null : dbDateToCivil(enrollment.endedOn),
        enrollment.studentSubjects
          .map((link) => link.subject.code)
          .sort()
          .join(", "),
      ]),
    };

    return {
      key: "student-profile",
      title: `Student profile — ${student.fullName}`,
      preamble: [
        { label: "Admission no", value: student.admissionNo ?? "—" },
        { label: "Name", value: student.fullName },
        { label: "Father", value: student.fatherName ?? "—" },
        { label: "Gender", value: student.gender },
        {
          label: "Date of birth",
          value:
            student.dateOfBirth === null
              ? "—"
              : civilLabel(dbDateToCivil(student.dateOfBirth)),
        },
        {
          label: "Class",
          value:
            active === undefined
              ? "—"
              : `${groupLabel(active.class.name, active.section.name)} (${active.batch.name})`,
        },
        {
          label: "Admitted",
          value: civilLabel(dbDateToCivil(student.admissionDate)),
        },
        { label: "Status", value: student.status },
        {
          label: "Address",
          value:
            [student.address, student.city]
              .filter((part): part is string => part !== null && part !== "")
              .join(", ") || "—",
        },
      ],
      sections: [guardians, enrollments],
    };
  });
}

export interface AdmissionsParams {
  from: CivilDate;
  to: CivilDate;
}

interface AdmissionRow {
  admissionDate: CivilDate;
  admissionNo: string;
  fullName: string;
  fatherName: string;
  group: string;
  city: string;
  studentId: string;
}

async function loadAdmissionRows(
  ctx: TenantContext,
  params: AdmissionsParams,
): Promise<AdmissionRow[]> {
  assertRange(params.from, params.to);
  return withReportRead(ctx, async (tx) => {
    const students = await tx.student.findMany({
      where: {
        admissionDate: {
          gte: civilToDbDate(params.from),
          lte: civilToDbDate(params.to),
        },
      },
      select: {
        id: true,
        admissionNo: true,
        fullName: true,
        fatherName: true,
        city: true,
        admissionDate: true,
        enrollments: {
          where: { deletedAt: null },
          orderBy: { enrolledOn: "asc" },
          take: 1,
          select: {
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
      orderBy: [{ admissionDate: "asc" }, { fullName: "asc" }],
    });
    return students.map((student) => {
      const enrollment = student.enrollments[0];
      return {
        studentId: student.id,
        admissionDate: dbDateToCivil(student.admissionDate),
        admissionNo: student.admissionNo ?? "—",
        fullName: student.fullName,
        fatherName: student.fatherName ?? "",
        group:
          enrollment === undefined
            ? ""
            : groupLabel(enrollment.class.name, enrollment.section.name),
        city: student.city ?? "",
      };
    });
  });
}

/** 03 §10.2 `admissions-register` — the plain chronological register. */
export async function resolveAdmissionsRegister(
  ctx: TenantContext,
  params: AdmissionsParams,
): Promise<TabularReport> {
  const rows = await loadAdmissionRows(ctx, params);
  return {
    key: "admissions-register",
    title: "Admissions register",
    subtitle: `${civilLabel(params.from)} – ${civilLabel(params.to)} · ${rows.length} admission(s)`,
    sections: [
      {
        columns: [
          { header: "Date", kind: "date" },
          { header: "Adm. No", width: 12 },
          { header: "Student", width: 26 },
          { header: "Father", width: 26 },
          { header: "Class", width: 12 },
          { header: "City", width: 14 },
        ],
        rows: rows.map((row) => [
          row.admissionDate,
          row.admissionNo,
          row.fullName,
          row.fatherName,
          row.group,
          row.city,
        ]),
      },
    ],
  };
}

/** 08 §7.2 `admissions` — register + admission-fee billing status. */
export async function resolveAdmissions(
  ctx: TenantContext,
  params: AdmissionsParams,
): Promise<TabularReport> {
  const rows = await loadAdmissionRows(ctx, params);
  const admissionFees = await withReportRead(ctx, async (tx) => {
    const items = await tx.feeInvoiceItem.findMany({
      where: {
        lineType: "charge",
        structureItem: { itemType: "admission" },
        invoice: {
          status: { not: "cancelled" },
          studentId: { in: rows.map((row) => row.studentId) },
        },
      },
      select: {
        amountPaisa: true,
        invoice: { select: { studentId: true, status: true } },
      },
    });
    const byStudent = new Map<
      string,
      { amountPaisa: bigint; status: string }
    >();
    for (const item of items) {
      const existing = byStudent.get(item.invoice.studentId);
      byStudent.set(item.invoice.studentId, {
        amountPaisa: (existing?.amountPaisa ?? 0n) + item.amountPaisa,
        status: item.invoice.status,
      });
    }
    return byStudent;
  });

  let feeTotal = 0n;
  const dataRows = rows.map((row) => {
    const fee = admissionFees.get(row.studentId);
    feeTotal += fee?.amountPaisa ?? 0n;
    return [
      row.admissionDate,
      row.admissionNo,
      row.fullName,
      row.fatherName,
      row.group,
      fee?.amountPaisa ?? null,
      fee?.status ?? "not billed",
    ];
  });

  return {
    key: "admissions",
    title: "Admission report",
    subtitle: `${civilLabel(params.from)} – ${civilLabel(params.to)} · ${rows.length} admission(s)`,
    sections: [
      {
        columns: [
          { header: "Date", kind: "date" },
          { header: "Adm. No", width: 12 },
          { header: "Student", width: 26 },
          { header: "Father", width: 26 },
          { header: "Class", width: 12 },
          { header: "Admission fee", kind: "money" },
          { header: "Fee status", width: 12 },
        ],
        rows: dataRows,
        totals: ["Total", null, null, null, null, feeTotal, null],
      },
    ],
  };
}
