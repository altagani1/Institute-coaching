"use client";

import { GraduationCapIcon, KeyRoundIcon, UserRoundIcon } from "lucide-react";
import Link from "next/link";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { InfoGrid } from "@/components/detail-page/info-grid";
import { formatCivil, isValidCivilDate } from "@/lib/dates";

import { EmploymentStatusBadge } from "@/features/teachers/components/employment-status-badge";
import { useTeacherQualifications } from "@/features/teachers/hooks";
import type { TeacherRow } from "@/features/teachers/types";
import { useOwnTeacher, usePortalScope } from "@/features/portal/hooks";
import { textOf } from "@/features/portal/portal-core";

/**
 * `/portal/profile` (07 §7.2): the teacher's OWN record (read-only — edits
 * are an admin affair in the teachers module) + qualifications (their own
 * rows are in the teacher pull bucket since the portal stage) + the
 * change-password link. Mirror reads; offline.
 */
export function MyProfile() {
  const scope = usePortalScope();
  const teacher = useOwnTeacher(scope) as TeacherRow | null | undefined;
  const qualifications = useTeacherQualifications(
    scope?.db ?? null,
    teacher?.id,
  );

  if (teacher === undefined) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (teacher === null) {
    return (
      <EmptyState
        icon={UserRoundIcon}
        title="No teacher profile linked"
        description="Your account has no teacher record yet — ask your administrator to link one."
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <Card className="gap-3 py-4">
        <CardHeader className="flex-row items-center justify-between px-4">
          <CardTitle className="text-sm">
            {textOf(teacher["full_name"], "Teacher")}
          </CardTitle>
          <EmploymentStatusBadge
            status={teacher.employment_status}
          />
        </CardHeader>
        <CardContent className="px-4">
          <InfoGrid
            columns={3}
            items={[
              { label: "Employee no", value: teacher.employee_no },
              { label: "Phone", value: teacher.phone_e164 },
              {
                label: "Joining date",
                value: isValidCivilDate(teacher.joining_date)
                  ? formatCivil(teacher.joining_date, "long")
                  : teacher.joining_date,
              },
              {
                label: "Experience",
                value:
                  teacher.experience_years === null
                    ? null
                    : `${teacher.experience_years} year${teacher.experience_years === 1 ? "" : "s"}`,
              },
              { label: "Address", value: teacher.address },
              {
                label: "CNIC",
                value:
                  teacher.cnic_enc === null ? null : "on file (masked)",
              },
            ]}
          />
        </CardContent>
      </Card>

      <Card className="gap-3 py-4">
        <CardHeader className="px-4">
          <CardTitle className="flex items-center gap-2 text-sm">
            <GraduationCapIcon
              className="size-4 text-muted-foreground"
              aria-hidden="true"
            />
            Qualifications
          </CardTitle>
        </CardHeader>
        <CardContent className="px-4">
          {qualifications === undefined ? (
            <Skeleton className="h-12 w-full" />
          ) : qualifications.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No qualifications on file.
            </p>
          ) : (
            <ul className="flex flex-col divide-y">
              {qualifications.map((row) => (
                <li key={row.id} className="flex flex-col gap-0.5 py-2">
                  <span className="text-sm font-medium">
                    {row.degree}
                    {row.grade !== null ? (
                      <Badge className="ms-2" variant="outline">
                        {row.grade}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {[row.institution, row.year_completed]
                      .filter((part) => part !== null)
                      .join(" · ") || "—"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <div>
        <Button asChild variant="outline" size="sm">
          <Link href="/change-password">
            <KeyRoundIcon /> Change password
          </Link>
        </Button>
      </div>
    </div>
  );
}
