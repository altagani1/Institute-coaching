"use client";

import * as React from "react";

import { StatusBadge } from "@/components/detail-page/status-badge";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  attendancePercentage,
  EMPTY_ATTENDANCE_COUNTS,
  type AttendanceCounts,
} from "@/lib/attendance";
import { asCivilDate, formatCivil, todayInZone, type CivilDate } from "@/lib/dates";

import {
  useAttendanceScope,
  useStudentMonthRecords,
} from "@/features/attendance/hooks";

/**
 * Per-student month statement (07 §5.2/§5.6) — offline, from the mirror.
 * Percentage uses the BINDING 07 §5.7 formula via `attendancePercentage`.
 *
 * Designed for embedding: the students profile adds an attendance tab with
 * ONE line —
 * `import { StudentAttendanceStatement } from "@/features/attendance/components/student-attendance-statement";`
 * and renders `<StudentAttendanceStatement studentId={id} />`.
 */

export function StudentAttendanceStatement({
  studentId,
  monthOf,
}: {
  studentId: string;
  /** Any day inside the month to show; defaults to the current month. */
  monthOf?: CivilDate;
}) {
  const scope = useAttendanceScope();
  const [defaultMonth] = React.useState<CivilDate>(() =>
    asCivilDate(`${todayInZone("Asia/Karachi").slice(0, 7)}-01`),
  );
  const records = useStudentMonthRecords(
    scope?.db,
    studentId,
    monthOf ?? defaultMonth,
  );

  if (records === undefined) {
    return <Skeleton className="h-32 w-full" aria-busy="true" />;
  }

  if (records.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No attendance was marked for this student in{" "}
        {formatCivil(monthOf ?? defaultMonth, "long").split(" ").slice(1).join(" ")}.
      </p>
    );
  }

  const counts: AttendanceCounts = { ...EMPTY_ATTENDANCE_COUNTS };
  for (const record of records) {
    if (record.status in counts) {
      counts[record.status as keyof AttendanceCounts] += 1;
    }
  }
  const percentage = attendancePercentage(counts);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="secondary" className="text-base">
          {percentage === null ? "—" : `${percentage.toFixed(1)}%`}
        </Badge>
        <span className="text-muted-foreground">
          {records.length} school day(s) · {counts.present} present ·{" "}
          {counts.absent} absent · {counts.late} late · {counts.leave} leave
          {counts.half_day > 0 ? ` · ${counts.half_day} half-day` : ""}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {records.map((record) => (
          <div
            key={record.date}
            className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs"
            title={record.remarks ?? undefined}
          >
            <span className="tabular-nums text-muted-foreground">
              {record.date.slice(8, 10)} {formatCivil(record.date, "medium").split(" ")[1]}
            </span>
            <StatusBadge status={record.status} />
          </div>
        ))}
      </div>
    </div>
  );
}
