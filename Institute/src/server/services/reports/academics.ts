import { forbiddenError } from "@/lib/errors";
import type { TenantContext } from "@/server/db/tenant";
import type { ReportCell, TabularReport } from "@/server/exports/tabular";
import {
  groupLabel,
  notFound,
  requireOwnTeacherId,
  withReportRead,
} from "@/server/services/reports/shared";

/**
 * Structure-shaped report resolvers (03 §10.2 `timetable-section` /
 * `timetable-teacher` / `capacity-utilization` / `subject-allocations`).
 * `timetable-teacher` is self-scoped for the teacher role.
 */

const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

function weekdayName(dayOfWeek: number): string {
  return WEEKDAYS[dayOfWeek - 1] ?? `Day ${dayOfWeek}`;
}

/** Prisma TIME columns round-trip as Date at 1970-01-01 UTC. */
function timeLabel(value: Date): string {
  return value.toISOString().slice(11, 16);
}

export interface TimetableSectionParams {
  sectionId: string;
  batchId: string;
}

export async function resolveTimetableSection(
  ctx: TenantContext,
  params: TimetableSectionParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const section = await tx.section.findFirst({
      where: { id: params.sectionId },
      select: { name: true, class: { select: { name: true } } },
    });
    if (section === null) throw notFound("Section not found.");

    const slots = await tx.classSchedule.findMany({
      where: { sectionId: params.sectionId, batchId: params.batchId },
      select: {
        dayOfWeek: true,
        startTime: true,
        endTime: true,
        room: true,
        subject: { select: { name: true } },
        teacher: { select: { fullName: true } },
      },
      orderBy: [{ dayOfWeek: "asc" }, { startTime: "asc" }],
    });

    return {
      key: "timetable-section",
      title: `Timetable — ${groupLabel(section.class.name, section.name)}`,
      subtitle: `${slots.length} weekly period(s)`,
      sections: [
        {
          columns: [
            { header: "Day", width: 12 },
            { header: "Start", width: 8 },
            { header: "End", width: 8 },
            { header: "Subject", width: 20 },
            { header: "Teacher", width: 24 },
            { header: "Room", width: 10 },
          ],
          rows: slots.map((slot) => [
            weekdayName(slot.dayOfWeek),
            timeLabel(slot.startTime),
            timeLabel(slot.endTime),
            slot.subject.name,
            slot.teacher?.fullName ?? "—",
            slot.room ?? "",
          ]),
        },
      ],
    };
  });
}

export interface TimetableTeacherParams {
  teacherId: string;
  batchId: string;
}

export async function resolveTimetableTeacher(
  ctx: TenantContext,
  params: TimetableTeacherParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    if (ctx.role === "teacher") {
      const ownId = await requireOwnTeacherId(tx, ctx);
      if (ownId !== params.teacherId) {
        throw forbiddenError("You may only export your own timetable.");
      }
    }

    const teacher = await tx.teacher.findFirst({
      where: { id: params.teacherId },
      select: { fullName: true },
    });
    if (teacher === null) throw notFound("Teacher not found.");

    const slots = await tx.classSchedule.findMany({
      where: { teacherId: params.teacherId, batchId: params.batchId },
      select: {
        dayOfWeek: true,
        startTime: true,
        endTime: true,
        room: true,
        subject: { select: { name: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
      },
      orderBy: [{ dayOfWeek: "asc" }, { startTime: "asc" }],
    });

    return {
      key: "timetable-teacher",
      title: `Timetable — ${teacher.fullName}`,
      subtitle: `${slots.length} weekly period(s)`,
      sections: [
        {
          columns: [
            { header: "Day", width: 12 },
            { header: "Start", width: 8 },
            { header: "End", width: 8 },
            { header: "Class", width: 12 },
            { header: "Subject", width: 20 },
            { header: "Room", width: 10 },
          ],
          rows: slots.map((slot) => [
            weekdayName(slot.dayOfWeek),
            timeLabel(slot.startTime),
            timeLabel(slot.endTime),
            groupLabel(slot.class.name, slot.section.name),
            slot.subject.name,
            slot.room ?? "",
          ]),
        },
      ],
    };
  });
}

export interface CapacityUtilizationParams {
  batchId: string;
}

export async function resolveCapacityUtilization(
  ctx: TenantContext,
  params: CapacityUtilizationParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const [sections, enrollments] = await Promise.all([
      tx.section.findMany({
        select: {
          id: true,
          name: true,
          capacity: true,
          class: { select: { name: true, levelOrder: true } },
        },
      }),
      tx.enrollment.groupBy({
        by: ["sectionId"],
        where: { status: "active", batchId: params.batchId },
        _count: { _all: true },
      }),
    ]);
    const counts = new Map(
      enrollments.map((row) => [row.sectionId, row._count._all]),
    );

    const ordered = sections.sort(
      (a, b) =>
        a.class.levelOrder - b.class.levelOrder || a.name.localeCompare(b.name),
    );

    let capacityTotal = 0;
    let enrolledTotal = 0;
    const rows: ReportCell[][] = ordered.map((section) => {
      const enrolled = counts.get(section.id) ?? 0;
      capacityTotal += section.capacity;
      enrolledTotal += enrolled;
      const utilization =
        section.capacity > 0 ? (enrolled / section.capacity) * 100 : 0;
      return [
        groupLabel(section.class.name, section.name),
        section.capacity,
        enrolled,
        Math.max(section.capacity - enrolled, 0),
        Math.round(utilization * 10) / 10,
      ];
    });

    return {
      key: "capacity-utilization",
      title: "Capacity utilization",
      subtitle: `${ordered.length} section(s)`,
      sections: [
        {
          columns: [
            { header: "Section", width: 16 },
            { header: "Capacity", kind: "number" },
            { header: "Enrolled", kind: "number" },
            { header: "Free seats", kind: "number" },
            { header: "Utilization %", kind: "number" },
          ],
          rows,
          totals: [
            "Total",
            capacityTotal,
            enrolledTotal,
            Math.max(capacityTotal - enrolledTotal, 0),
            capacityTotal > 0
              ? Math.round((enrolledTotal / capacityTotal) * 1000) / 10
              : 0,
          ],
        },
      ],
    };
  });
}

export interface SubjectAllocationsParams {
  batchId: string;
}

export async function resolveSubjectAllocations(
  ctx: TenantContext,
  params: SubjectAllocationsParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const assignments = await tx.teacherAssignment.findMany({
      where: { batchId: params.batchId },
      select: {
        subject: { select: { name: true, code: true } },
        class: { select: { name: true, levelOrder: true } },
        section: { select: { name: true } },
        teacher: { select: { fullName: true } },
      },
    });

    const rows = assignments
      .sort(
        (a, b) =>
          a.class.levelOrder - b.class.levelOrder ||
          a.section.name.localeCompare(b.section.name) ||
          a.subject.name.localeCompare(b.subject.name),
      )
      .map((assignment) => [
        groupLabel(assignment.class.name, assignment.section.name),
        `${assignment.subject.name} (${assignment.subject.code})`,
        assignment.teacher.fullName,
      ]);

    return {
      key: "subject-allocations",
      title: "Subject allocations",
      subtitle: `${rows.length} allocation(s)`,
      sections: [
        {
          columns: [
            { header: "Section", width: 16 },
            { header: "Subject", width: 26 },
            { header: "Teacher", width: 26 },
          ],
          rows,
        },
      ],
    };
  });
}
