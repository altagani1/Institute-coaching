import {
  attendancePercentage,
  isEnrollmentActiveOn,
  type AttendanceCounts,
} from "@/lib/attendance";
import type { CivilDate } from "@/lib/dates";
import { forbiddenError } from "@/lib/errors";
import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import type {
  ReportCell,
  ReportColumn,
  TabularReport,
} from "@/server/exports/tabular";
import {
  assertRange,
  civilLabel,
  civilToDbDate,
  dbDateToCivil,
  groupLabel,
  loadScopeForRole,
  monthLabel,
  monthWindow,
  notFound,
  scopeGroupFilter,
  withReportRead,
  type MonthKey,
} from "@/server/services/reports/shared";

/**
 * Attendance report resolvers (03 §10.2 + 08 §7.2). All derivations honor
 * the exception-based model (07 §5.2): a sheet is the "this group-day was
 * marked" fact; entries exist only for deviations from *present* (plus
 * explicit present overrides), so present = roster − non-present exceptions.
 * The attendance % formula is `lib/attendance.ts`'s binding definition.
 *
 * Teacher role: every resolver re-derives own scope from
 * `teacher_assignments` and filters/asserts (ADR-5 "(own)" — the query
 * param is a convenience, never an authority).
 */

const STATUS_MARK: Record<string, string> = {
  present: "P",
  absent: "A",
  late: "L",
  leave: "Lv",
  half_day: "H",
};

function emptyCounts(): AttendanceCounts {
  return { present: 0, absent: 0, late: 0, leave: 0, half_day: 0 };
}

function addStatus(counts: AttendanceCounts, status: string): void {
  if (status in counts) {
    counts[status as keyof AttendanceCounts] += 1;
  }
}

function percentCell(counts: AttendanceCounts): ReportCell {
  const percent = attendancePercentage(counts);
  return percent === null ? null : Math.round(percent * 10) / 10;
}

/* -------------------------------------------------------------------------- *
 * attendance-absentees — one day's exceptions (03 §10.2)
 * -------------------------------------------------------------------------- */

export interface AbsenteesParams {
  date: CivilDate;
}

export async function resolveAttendanceAbsentees(
  ctx: TenantContext,
  params: AbsenteesParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const scope = await loadScopeForRole(tx, ctx);
    const groups = scope === null ? null : scopeGroupFilter(scope);
    if (groups !== null && groups.length === 0) {
      throw forbiddenError("You have no assigned groups.");
    }

    const sheets = await tx.attendanceSheet.findMany({
      where: {
        sheetType: "student",
        attendanceDate: civilToDbDate(params.date),
        ...(groups !== null ? { OR: groups } : {}),
      },
      select: {
        class: { select: { name: true } },
        section: { select: { name: true } },
        entries: {
          where: { status: { not: "present" } },
          select: {
            status: true,
            remarks: true,
            student: {
              select: {
                fullName: true,
                admissionNo: true,
                enrollments: {
                  where: { status: "active", deletedAt: null },
                  select: { rollNo: true },
                  take: 1,
                },
              },
            },
          },
        },
      },
    });

    const rows: ReportCell[][] = [];
    for (const sheet of sheets) {
      for (const entry of sheet.entries) {
        rows.push([
          entry.student?.admissionNo ?? "—",
          entry.student?.fullName ?? "—",
          groupLabel(sheet.class?.name, sheet.section?.name),
          entry.student?.enrollments[0]?.rollNo ?? "",
          entry.status,
          entry.remarks ?? "",
        ]);
      }
    }
    rows.sort(
      (a, b) =>
        String(a[2]).localeCompare(String(b[2])) ||
        String(a[1]).localeCompare(String(b[1])),
    );

    return {
      key: "attendance-absentees",
      title: "Absentee report",
      subtitle: `${civilLabel(params.date)} · ${rows.length} exception(s) across ${sheets.length} marked register(s)`,
      sections: [
        {
          columns: [
            { header: "Adm. No", width: 12 },
            { header: "Student", width: 26 },
            { header: "Class", width: 12 },
            { header: "Roll", width: 7 },
            { header: "Status", width: 10 },
            { header: "Remarks", width: 30 },
          ],
          rows,
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * attendance-register — monthly grid for one section (08 §7.2)
 * -------------------------------------------------------------------------- */

export interface AttendanceRegisterParams {
  sectionId: string;
  month: MonthKey;
  batchId?: string | undefined;
}

export async function resolveAttendanceRegister(
  ctx: TenantContext,
  params: AttendanceRegisterParams,
): Promise<TabularReport> {
  const window = monthWindow(params.month);
  return withReportRead(ctx, async (tx) => {
    const section = await tx.section.findFirst({
      where: { id: params.sectionId },
      select: {
        id: true,
        name: true,
        classId: true,
        class: { select: { name: true } },
      },
    });
    if (section === null) throw notFound("Section not found.");

    const scope = await loadScopeForRole(tx, ctx);
    if (scope !== null) {
      const covered = scope.groups.some(
        (group) =>
          group.sectionId === params.sectionId &&
          (params.batchId === undefined || group.batchId === params.batchId),
      );
      if (!covered) {
        throw forbiddenError("You are not assigned to this section.");
      }
    }

    const [sheets, enrollments] = await Promise.all([
      tx.attendanceSheet.findMany({
        where: {
          sheetType: "student",
          sectionId: params.sectionId,
          ...(params.batchId !== undefined ? { batchId: params.batchId } : {}),
          attendanceDate: {
            gte: civilToDbDate(window.start),
            lte: civilToDbDate(window.end),
          },
        },
        select: {
          attendanceDate: true,
          entries: {
            select: { studentId: true, status: true },
          },
        },
        orderBy: { attendanceDate: "asc" },
      }),
      tx.enrollment.findMany({
        where: {
          sectionId: params.sectionId,
          ...(params.batchId !== undefined ? { batchId: params.batchId } : {}),
        },
        select: {
          studentId: true,
          rollNo: true,
          status: true,
          enrolledOn: true,
          endedOn: true,
          student: { select: { fullName: true } },
        },
      }),
    ]);

    const days = sheets.map((sheet) => dbDateToCivil(sheet.attendanceDate));
    const entryMaps = sheets.map(
      (sheet) =>
        new Map(
          sheet.entries
            .filter((entry) => entry.studentId !== null)
            .map((entry) => [
              entry.studentId as string,
              entry.status as string,
            ]),
        ),
    );

    const roster = enrollments
      .map((enrollment) => ({
        studentId: enrollment.studentId,
        rollNo: enrollment.rollNo ?? "",
        name: enrollment.student.fullName,
        enrollmentLike: {
          status: enrollment.status,
          enrolled_on: dbDateToCivil(enrollment.enrolledOn),
          ended_on:
            enrollment.endedOn === null
              ? null
              : dbDateToCivil(enrollment.endedOn),
        },
      }))
      // Only students on roll at some point during the month.
      .filter((member) =>
        days.some((day) => isEnrollmentActiveOn(member.enrollmentLike, day)),
      )
      .sort((a, b) =>
        a.rollNo.localeCompare(b.rollNo, undefined, { numeric: true }),
      );

    const columns: ReportColumn[] = [
      { header: "Roll", width: 7 },
      { header: "Student", width: 26 },
      ...days.map((day): ReportColumn => ({
        header: String(Number(day.slice(8, 10))),
        kind: "text",
        width: 4,
      })),
      { header: "P", kind: "number", width: 5 },
      { header: "A", kind: "number", width: 5 },
      { header: "L", kind: "number", width: 5 },
      { header: "Lv", kind: "number", width: 5 },
      { header: "H", kind: "number", width: 5 },
      { header: "%", kind: "number", width: 7 },
    ];

    const rows: ReportCell[][] = roster.map((member) => {
      const counts = emptyCounts();
      const marks: ReportCell[] = days.map((day, index) => {
        if (!isEnrollmentActiveOn(member.enrollmentLike, day)) return "";
        const status = entryMaps[index]?.get(member.studentId) ?? "present";
        addStatus(counts, status);
        return STATUS_MARK[status] ?? "?";
      });
      return [
        member.rollNo,
        member.name,
        ...marks,
        counts.present,
        counts.absent,
        counts.late,
        counts.leave,
        counts.half_day,
        percentCell(counts),
      ];
    });

    return {
      key: "attendance-register",
      title: `Attendance register — ${groupLabel(section.class.name, section.name)}`,
      subtitle: `${monthLabel(params.month)} · ${days.length} marked day(s) · P present, A absent, L late, Lv leave, H half-day`,
      sections: [{ columns, rows }],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * attendance-student-statement — one student's day-by-day record (03 §10.2)
 * -------------------------------------------------------------------------- */

export interface StudentStatementParams {
  studentId: string;
  from: CivilDate;
  to: CivilDate;
}

export async function resolveAttendanceStudentStatement(
  ctx: TenantContext,
  params: StudentStatementParams,
): Promise<TabularReport> {
  assertRange(params.from, params.to);
  return withReportRead(ctx, async (tx) => {
    const student = await tx.student.findFirst({
      where: { id: params.studentId },
      select: {
        fullName: true,
        admissionNo: true,
        enrollments: {
          where: { deletedAt: null },
          select: {
            classId: true,
            sectionId: true,
            batchId: true,
            status: true,
            enrolledOn: true,
            endedOn: true,
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
    });
    if (student === null) throw notFound("Student not found.");

    const scope = await loadScopeForRole(tx, ctx);
    if (scope !== null) {
      const covered = student.enrollments.some((enrollment) =>
        scope.groups.some(
          (group) =>
            group.classId === enrollment.classId &&
            group.sectionId === enrollment.sectionId &&
            group.batchId === enrollment.batchId,
        ),
      );
      if (!covered) {
        throw forbiddenError("This student is not in your assigned groups.");
      }
    }

    const sheets = await tx.attendanceSheet.findMany({
      where: {
        sheetType: "student",
        attendanceDate: {
          gte: civilToDbDate(params.from),
          lte: civilToDbDate(params.to),
        },
        OR: student.enrollments.map((enrollment) => ({
          classId: enrollment.classId,
          sectionId: enrollment.sectionId,
          batchId: enrollment.batchId,
        })),
      },
      select: {
        attendanceDate: true,
        classId: true,
        sectionId: true,
        batchId: true,
        class: { select: { name: true } },
        section: { select: { name: true } },
        entries: {
          where: { studentId: params.studentId },
          select: { status: true, remarks: true },
        },
      },
      orderBy: { attendanceDate: "asc" },
    });

    const counts = emptyCounts();
    const rows: ReportCell[][] = [];
    for (const sheet of sheets) {
      const day = dbDateToCivil(sheet.attendanceDate);
      const enrollment = student.enrollments.find(
        (candidate) =>
          candidate.classId === sheet.classId &&
          candidate.sectionId === sheet.sectionId &&
          candidate.batchId === sheet.batchId,
      );
      if (enrollment === undefined) continue;
      const active = isEnrollmentActiveOn(
        {
          status: enrollment.status,
          enrolled_on: dbDateToCivil(enrollment.enrolledOn),
          ended_on:
            enrollment.endedOn === null
              ? null
              : dbDateToCivil(enrollment.endedOn),
        },
        day,
      );
      if (!active) continue;
      const entry = sheet.entries[0];
      const status = entry?.status ?? "present";
      addStatus(counts, status);
      rows.push([
        day,
        groupLabel(sheet.class?.name, sheet.section?.name),
        status,
        entry?.remarks ?? "",
      ]);
    }

    const percent = percentCell(counts);
    return {
      key: "attendance-student-statement",
      title: `Attendance statement — ${student.fullName}`,
      preamble: [
        { label: "Admission no", value: student.admissionNo ?? "—" },
        {
          label: "Range",
          value: `${civilLabel(params.from)} – ${civilLabel(params.to)}`,
        },
        {
          label: "Summary",
          value:
            `${counts.present} present · ${counts.absent} absent · ` +
            `${counts.late} late · ${counts.leave} leave · ${counts.half_day} half-day` +
            (percent === null ? "" : ` · ${percent}%`),
        },
      ],
      sections: [
        {
          columns: [
            { header: "Date", kind: "date" },
            { header: "Class", width: 12 },
            { header: "Status", width: 10 },
            { header: "Remarks", width: 30 },
          ],
          rows,
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * attendance-summary — per-group aggregates over a range (08 §7.2, strategy C)
 * -------------------------------------------------------------------------- */

export interface AttendanceSummaryParams {
  from: CivilDate;
  to: CivilDate;
  classId?: string | undefined;
  sectionId?: string | undefined;
}

export async function resolveAttendanceSummary(
  ctx: TenantContext,
  params: AttendanceSummaryParams,
): Promise<TabularReport> {
  assertRange(params.from, params.to);
  return withReportRead(ctx, async (tx) => {
    const scope = await loadScopeForRole(tx, ctx);
    const groups = scope === null ? null : scopeGroupFilter(scope);
    if (groups !== null && groups.length === 0) {
      throw forbiddenError("You have no assigned groups.");
    }

    const sheets = await tx.attendanceSheet.findMany({
      where: {
        sheetType: "student",
        attendanceDate: {
          gte: civilToDbDate(params.from),
          lte: civilToDbDate(params.to),
        },
        ...(params.classId !== undefined ? { classId: params.classId } : {}),
        ...(params.sectionId !== undefined
          ? { sectionId: params.sectionId }
          : {}),
        ...(groups !== null ? { OR: groups } : {}),
      },
      select: {
        classId: true,
        sectionId: true,
        rosterCount: true,
        class: { select: { name: true, levelOrder: true } },
        section: { select: { name: true } },
        entries: {
          where: { status: { not: "present" } },
          select: { status: true },
        },
      },
    });

    interface GroupAggregate {
      label: string;
      levelOrder: number;
      days: number;
      counts: AttendanceCounts;
    }
    const byGroup = new Map<string, GroupAggregate>();
    for (const sheet of sheets) {
      const key = `${sheet.classId}|${sheet.sectionId}`;
      let aggregate = byGroup.get(key);
      if (aggregate === undefined) {
        aggregate = {
          label: groupLabel(sheet.class?.name, sheet.section?.name),
          levelOrder: sheet.class?.levelOrder ?? 0,
          days: 0,
          counts: emptyCounts(),
        };
        byGroup.set(key, aggregate);
      }
      aggregate.days += 1;
      const exceptions = sheet.entries.length;
      const roster = sheet.rosterCount ?? exceptions;
      aggregate.counts.present += Math.max(roster - exceptions, 0);
      for (const entry of sheet.entries) {
        addStatus(aggregate.counts, entry.status);
      }
    }

    const rows = [...byGroup.values()]
      .sort(
        (a, b) => a.levelOrder - b.levelOrder || a.label.localeCompare(b.label),
      )
      .map((aggregate) => [
        aggregate.label,
        aggregate.days,
        aggregate.counts.present,
        aggregate.counts.absent,
        aggregate.counts.late,
        aggregate.counts.leave,
        aggregate.counts.half_day,
        percentCell(aggregate.counts),
      ]);

    return {
      key: "attendance-summary",
      title: "Attendance summary",
      subtitle: `${civilLabel(params.from)} – ${civilLabel(params.to)} · ${sheets.length} marked register(s)`,
      sections: [
        {
          columns: [
            { header: "Section", width: 16 },
            { header: "Days marked", kind: "number" },
            { header: "Present", kind: "number" },
            { header: "Absent", kind: "number" },
            { header: "Late", kind: "number" },
            { header: "Leave", kind: "number" },
            { header: "Half-day", kind: "number" },
            { header: "Attendance %", kind: "number" },
          ],
          rows,
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Teacher attendance (03 §10.2 summary + 08 §7.2 report)
 * -------------------------------------------------------------------------- */

interface TeacherAttendanceData {
  schoolDays: number;
  summaryRows: ReportCell[][];
  exceptionRows: ReportCell[][];
}

async function loadTeacherAttendance(
  tx: TenantTransaction,
  month: MonthKey,
): Promise<TeacherAttendanceData> {
  const window = monthWindow(month);
  const [sheets, teachers] = await Promise.all([
    tx.attendanceSheet.findMany({
      where: {
        sheetType: "teacher",
        attendanceDate: {
          gte: civilToDbDate(window.start),
          lte: civilToDbDate(window.end),
        },
      },
      select: {
        attendanceDate: true,
        entries: {
          select: {
            teacherId: true,
            status: true,
            remarks: true,
            teacher: { select: { fullName: true } },
          },
        },
      },
      orderBy: { attendanceDate: "asc" },
    }),
    tx.teacher.findMany({
      where: { employmentStatus: "active" },
      select: { id: true, fullName: true, employeeNo: true },
      orderBy: { fullName: "asc" },
    }),
  ]);

  const schoolDays = sheets.length;
  const countsByTeacher = new Map<string, AttendanceCounts>(
    teachers.map((teacher) => [teacher.id, emptyCounts()]),
  );
  // Exception model: start everyone at `schoolDays` present, then move each
  // non-present exception out of the present bucket.
  for (const counts of countsByTeacher.values()) counts.present = schoolDays;

  const exceptionRows: ReportCell[][] = [];
  for (const sheet of sheets) {
    const day = dbDateToCivil(sheet.attendanceDate);
    for (const entry of sheet.entries) {
      if (entry.teacherId === null) continue;
      const counts = countsByTeacher.get(entry.teacherId);
      if (counts !== undefined && entry.status !== "present") {
        counts.present -= 1;
        addStatus(counts, entry.status);
      }
      if (entry.status !== "present") {
        exceptionRows.push([
          day,
          entry.teacher?.fullName ?? "—",
          entry.status,
          entry.remarks ?? "",
        ]);
      }
    }
  }

  const summaryRows: ReportCell[][] = teachers.map((teacher) => {
    const counts = countsByTeacher.get(teacher.id) ?? emptyCounts();
    return [
      teacher.employeeNo ?? "—",
      teacher.fullName,
      schoolDays,
      counts.present,
      counts.absent,
      counts.late,
      counts.leave,
      counts.half_day,
      schoolDays === 0 ? null : percentCell(counts),
    ];
  });

  return { schoolDays, summaryRows, exceptionRows };
}

const TEACHER_SUMMARY_COLUMNS: ReportColumn[] = [
  { header: "Emp. No", width: 10 },
  { header: "Teacher", width: 26 },
  { header: "School days", kind: "number" },
  { header: "Present", kind: "number" },
  { header: "Absent", kind: "number" },
  { header: "Late", kind: "number" },
  { header: "Leave", kind: "number" },
  { header: "Half-day", kind: "number" },
  { header: "Attendance %", kind: "number" },
];

export interface TeacherAttendanceParams {
  month: MonthKey;
}

/** 03 §10.2 `attendance-teacher-summary` — per-teacher counts (XLSX). */
export async function resolveAttendanceTeacherSummary(
  ctx: TenantContext,
  params: TeacherAttendanceParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const data = await loadTeacherAttendance(tx, params.month);
    return {
      key: "attendance-teacher-summary",
      title: "Teacher attendance summary",
      subtitle: `${monthLabel(params.month)} · ${data.schoolDays} marked day(s)`,
      sections: [{ columns: TEACHER_SUMMARY_COLUMNS, rows: data.summaryRows }],
    };
  });
}

/** 08 §7.2 `teacher-attendance` — summary + exception log. */
export async function resolveTeacherAttendance(
  ctx: TenantContext,
  params: TeacherAttendanceParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const data = await loadTeacherAttendance(tx, params.month);
    return {
      key: "teacher-attendance",
      title: "Teacher attendance report",
      subtitle: `${monthLabel(params.month)} · ${data.schoolDays} marked day(s)`,
      sections: [
        {
          heading: "Monthly summary",
          columns: TEACHER_SUMMARY_COLUMNS,
          rows: data.summaryRows,
        },
        {
          heading: "Exceptions",
          columns: [
            { header: "Date", kind: "date" },
            { header: "Teacher", width: 26 },
            { header: "Status", width: 10 },
            { header: "Remarks", width: 30 },
          ],
          rows: data.exceptionRows,
        },
      ],
    };
  });
}
