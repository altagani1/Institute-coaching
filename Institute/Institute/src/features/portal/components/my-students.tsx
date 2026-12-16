"use client";

import { GraduationCapIcon } from "lucide-react";
import Link from "next/link";

import { EmptyState } from "@/components/states/empty-state";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import { useAttendanceSettings, useToday } from "@/features/attendance/hooks";
import {
  useGroupRosters,
  useOwnTeacher,
  usePortalScope,
  useTeacherGroups,
} from "@/features/portal/hooks";

/**
 * `/portal/students` (07 §7.2 "My classes → roster"): the teacher's
 * students across every assigned group, grouped by section — read-only,
 * fully offline (mirror-only), with links into the students module's
 * profile (the teacher's `students:read (own)` view).
 */
export function MyStudents() {
  const scope = usePortalScope();
  const db = scope?.db;
  const settings = useAttendanceSettings(db);
  const today = useToday(settings.timeZone);
  const teacher = useOwnTeacher(scope);
  const groups = useTeacherGroups(db, teacher?.id);
  const rosters = useGroupRosters(db, groups, today);

  if (rosters === undefined) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  if (rosters.length === 0) {
    return (
      <EmptyState
        icon={GraduationCapIcon}
        title="No students yet"
        description="Rosters of your assigned sections appear here."
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {rosters.map((roster) => (
        <Card key={roster.group.key} className="gap-3 py-4">
          <CardHeader className="px-4">
            <CardTitle className="text-sm">
              {roster.groupLabelText}
              <span className="ms-2 text-xs font-normal text-muted-foreground">
                {roster.students.length} student
                {roster.students.length === 1 ? "" : "s"}
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4">
            {roster.students.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No active students in this section.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-20">Roll no</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Admission no</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {roster.students.map((student) => (
                    <TableRow key={student.id}>
                      <TableCell className="tabular-nums">
                        {student.rollNo ?? "—"}
                      </TableCell>
                      <TableCell>
                        <Link
                          className="font-medium underline-offset-2 hover:underline"
                          href={`/students/${student.id}`}
                        >
                          {student.name}
                        </Link>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {student.admissionNo ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
