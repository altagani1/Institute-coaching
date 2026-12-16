import { forbiddenError } from "@/lib/errors";
import type { TenantContext } from "@/server/db/tenant";
import type { TabularReport } from "@/server/exports/tabular";
import {
  dbDateToCivil,
  monthLabel,
  monthWindow,
  notFound,
  requireOwnTeacherId,
  withReportRead,
  type MonthKey,
} from "@/server/services/reports/shared";

/**
 * Teacher-shaped report resolvers (03 §10.2 `teachers-directory` /
 * `teacher-workload` / `teacher-salary-history`, 08 §7.2 `salary-register`).
 * `teacher-salary-history` is self-scoped for the teacher role (07 §4.4):
 * the parameter is a convenience, never an authority.
 */

export async function resolveTeachersDirectory(
  ctx: TenantContext,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const teachers = await tx.teacher.findMany({
      select: {
        employeeNo: true,
        fullName: true,
        gender: true,
        joiningDate: true,
        experienceYears: true,
        employmentStatus: true,
        qualifications: {
          where: { deletedAt: null },
          select: { degree: true },
          orderBy: { yearCompleted: "desc" },
        },
      },
      orderBy: { fullName: "asc" },
    });

    return {
      key: "teachers-directory",
      title: "Teachers directory",
      subtitle: `${teachers.length} teacher(s)`,
      sections: [
        {
          columns: [
            { header: "Emp. No", width: 10 },
            { header: "Name", width: 26 },
            { header: "Gender", width: 9 },
            { header: "Joining date", kind: "date" },
            { header: "Experience (yrs)", kind: "number" },
            { header: "Status", width: 12 },
            { header: "Qualifications", width: 34 },
          ],
          rows: teachers.map((teacher) => [
            teacher.employeeNo ?? "—",
            teacher.fullName,
            teacher.gender,
            dbDateToCivil(teacher.joiningDate),
            teacher.experienceYears,
            teacher.employmentStatus,
            teacher.qualifications.map((q) => q.degree).join(", "),
          ]),
        },
      ],
    };
  });
}

export interface TeacherWorkloadParams {
  batchId: string;
}

export async function resolveTeacherWorkload(
  ctx: TenantContext,
  params: TeacherWorkloadParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const [assignments, schedules] = await Promise.all([
      tx.teacherAssignment.findMany({
        where: { batchId: params.batchId },
        select: {
          teacherId: true,
          subjectId: true,
          classId: true,
          sectionId: true,
          teacher: { select: { fullName: true, employeeNo: true } },
          subject: { select: { code: true } },
        },
      }),
      tx.classSchedule.findMany({
        where: { batchId: params.batchId, teacherId: { not: null } },
        select: { teacherId: true },
      }),
    ]);

    interface WorkloadRow {
      name: string;
      employeeNo: string;
      subjects: Set<string>;
      groups: Set<string>;
      assignments: number;
      weeklyPeriods: number;
    }
    const byTeacher = new Map<string, WorkloadRow>();
    for (const assignment of assignments) {
      let row = byTeacher.get(assignment.teacherId);
      if (row === undefined) {
        row = {
          name: assignment.teacher.fullName,
          employeeNo: assignment.teacher.employeeNo ?? "—",
          subjects: new Set(),
          groups: new Set(),
          assignments: 0,
          weeklyPeriods: 0,
        };
        byTeacher.set(assignment.teacherId, row);
      }
      row.assignments += 1;
      row.subjects.add(assignment.subject.code);
      row.groups.add(`${assignment.classId}|${assignment.sectionId}`);
    }
    for (const schedule of schedules) {
      const row = byTeacher.get(schedule.teacherId ?? "");
      if (row !== undefined) row.weeklyPeriods += 1;
    }

    const rows = [...byTeacher.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    return {
      key: "teacher-workload",
      title: "Teacher workload",
      subtitle: `${rows.length} teacher(s) with assignments`,
      sections: [
        {
          columns: [
            { header: "Emp. No", width: 10 },
            { header: "Teacher", width: 26 },
            { header: "Subjects", width: 24 },
            { header: "Sections", kind: "number" },
            { header: "Assignments", kind: "number" },
            { header: "Weekly periods", kind: "number" },
          ],
          rows: rows.map((row) => [
            row.employeeNo,
            row.name,
            [...row.subjects].sort().join(", "),
            row.groups.size,
            row.assignments,
            row.weeklyPeriods,
          ]),
        },
      ],
    };
  });
}

export interface TeacherSalaryHistoryParams {
  teacherId: string;
}

export async function resolveTeacherSalaryHistory(
  ctx: TenantContext,
  params: TeacherSalaryHistoryParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    // 07 §4.4: teachers may only export their OWN salary history.
    if (ctx.role === "teacher") {
      const ownId = await requireOwnTeacherId(tx, ctx);
      if (ownId !== params.teacherId) {
        throw forbiddenError("You may only export your own salary history.");
      }
    }

    const teacher = await tx.teacher.findFirst({
      where: { id: params.teacherId },
      select: {
        fullName: true,
        employeeNo: true,
        joiningDate: true,
        monthlySalaryPaisa: true,
        salaryRevisions: {
          select: {
            effectiveFrom: true,
            monthlySalaryPaisa: true,
            reason: true,
          },
          orderBy: { effectiveFrom: "desc" },
        },
        salaryPayslips: {
          select: {
            period: true,
            grossPaisa: true,
            allowancesPaisa: true,
            deductionsPaisa: true,
            netPaisa: true,
            status: true,
            paidAt: true,
          },
          orderBy: { period: "desc" },
        },
      },
    });
    if (teacher === null) throw notFound("Teacher not found.");

    return {
      key: "teacher-salary-history",
      title: `Salary history — ${teacher.fullName}`,
      preamble: [
        { label: "Employee no", value: teacher.employeeNo ?? "—" },
        {
          label: "Joining date",
          value: dbDateToCivil(teacher.joiningDate),
        },
      ],
      sections: [
        {
          heading: "Salary revisions",
          columns: [
            { header: "Effective from", kind: "date" },
            { header: "Monthly salary", kind: "money" },
            { header: "Reason", width: 30 },
          ],
          rows: teacher.salaryRevisions.map((revision) => [
            dbDateToCivil(revision.effectiveFrom),
            revision.monthlySalaryPaisa,
            revision.reason ?? "",
          ]),
        },
        {
          heading: "Payslips",
          columns: [
            { header: "Period", width: 14 },
            { header: "Gross", kind: "money" },
            { header: "Allowances", kind: "money" },
            { header: "Deductions", kind: "money" },
            { header: "Net", kind: "money" },
            { header: "Status", width: 10 },
          ],
          rows: teacher.salaryPayslips.map((slip) => [
            monthLabel(dbDateToCivil(slip.period).slice(0, 7)),
            slip.grossPaisa,
            slip.allowancesPaisa,
            slip.deductionsPaisa,
            slip.netPaisa,
            slip.status,
          ]),
        },
      ],
    };
  });
}

export interface SalaryRegisterParams {
  month: MonthKey;
}

/** 08 §7.2 `salary-register` — payslips + linked vouchers for one period. */
export async function resolveSalaryRegister(
  ctx: TenantContext,
  params: SalaryRegisterParams,
): Promise<TabularReport> {
  const { start } = monthWindow(params.month);
  return withReportRead(ctx, async (tx) => {
    const payslips = await tx.salaryPayslip.findMany({
      where: { period: new Date(`${start}T00:00:00.000Z`) },
      select: {
        grossPaisa: true,
        allowancesPaisa: true,
        deductionsPaisa: true,
        netPaisa: true,
        status: true,
        teacher: { select: { fullName: true, employeeNo: true } },
        expenseVoucher: { select: { voucherNo: true } },
      },
      orderBy: { teacher: { fullName: "asc" } },
    });

    let gross = 0n;
    let deductions = 0n;
    let allowances = 0n;
    let net = 0n;
    for (const slip of payslips) {
      gross += slip.grossPaisa;
      allowances += slip.allowancesPaisa;
      deductions += slip.deductionsPaisa;
      net += slip.netPaisa;
    }

    return {
      key: "salary-register",
      title: "Teacher salary register",
      subtitle: `${monthLabel(params.month)} · ${payslips.length} payslip(s)`,
      sections: [
        {
          columns: [
            { header: "Emp. No", width: 10 },
            { header: "Teacher", width: 26 },
            { header: "Gross", kind: "money" },
            { header: "Allowances", kind: "money" },
            { header: "Deductions", kind: "money" },
            { header: "Net", kind: "money" },
            { header: "Status", width: 10 },
            { header: "Voucher", width: 14 },
          ],
          rows: payslips.map((slip) => [
            slip.teacher.employeeNo ?? "—",
            slip.teacher.fullName,
            slip.grossPaisa,
            slip.allowancesPaisa,
            slip.deductionsPaisa,
            slip.netPaisa,
            slip.status,
            slip.expenseVoucher?.voucherNo ?? "",
          ]),
          totals: [
            "Total",
            null,
            gross,
            allowances,
            deductions,
            net,
            null,
            null,
          ],
        },
      ],
    };
  });
}
