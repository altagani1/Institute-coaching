"use client";

import {
  BanIcon,
  ChevronDownIcon,
  PencilIcon,
  PlaneIcon,
  UndoIcon,
  UserXIcon,
} from "lucide-react";
import { useParams } from "next/navigation";
import * as React from "react";

import { RecordSyncChip } from "@/components/data-table";
import { DetailShell, InfoGrid, type DetailTab } from "@/components/detail-page";
import { formatPkPhone } from "@/components/forms";
import { ErrorState } from "@/components/states/error-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatCivil, todayInZone, type CivilDate } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";

import { useAssignmentCount, useOfflineDb, useTeacher } from "../hooks";
import { e164ToLocalPhone, GENDER_LABEL, type EmploymentStatus } from "../schemas";
import { CNIC_MASK, tenureLabel } from "../types";
import { AssignmentsTab } from "./assignments-tab";
import { DocumentsTab } from "./documents-tab";
import { EmploymentStatusBadge } from "./employment-status-badge";
import { NotesTab } from "./notes-tab";
import { ProfileEditSheet } from "./profile-edit-sheet";
import { QualificationsTab } from "./qualifications-tab";
import { SalaryTab } from "./salary-tab";
import { StatusChangeDialog } from "./status-change-dialog";

/**
 * /teachers/[teacherId] — Class-B offline detail (07 §4.2): tabs over the
 * Dexie mirror. Salary and Notes are admin-only (permission-hidden AND
 * bucket-scoped — non-admin mirrors never receive those rows). Status
 * transitions and salary revisions are online Server Actions; profile and
 * qualification edits work offline.
 */
export function TeacherDetailScreen() {
  const params = useParams<{ teacherId: string }>();
  const teacherId = params.teacherId;
  const db = useOfflineDb();
  const teacher = useTeacher(db, teacherId);
  const assignmentCount = useAssignmentCount(db, teacherId);
  const online = useOnlineStatus();
  const canEdit = usePermission("teachers:update");

  const [editOpen, setEditOpen] = React.useState(false);
  const [statusTarget, setStatusTarget] =
    React.useState<EmploymentStatus | null>(null);

  // One clock per tenant (ADR-8; institutes default to Asia/Karachi).
  const today = todayInZone("Asia/Karachi");

  if (db === null || teacher === undefined) {
    return <PageSkeleton statCards={0} table tableRows={6} />;
  }
  if (teacher === null) {
    return (
      <ErrorState
        title="Teacher not found"
        description="The profile may still be syncing to this device, or it was deleted."
        code="TCH_NOT_FOUND"
      />
    );
  }

  const phoneLocal = e164ToLocalPhone(teacher.phone_e164);

  const tabs: DetailTab[] = [
    {
      value: "overview",
      label: "Overview",
      content: (
        <InfoGrid
          columns={3}
          items={[
            { label: "Employee #", value: teacher.employee_no },
            { label: "Gender", value: GENDER_LABEL[teacher.gender] },
            {
              label: "Phone",
              value: phoneLocal === "" ? null : formatPkPhone(phoneLocal),
            },
            {
              label: "CNIC",
              value: teacher.cnic_enc == null ? null : CNIC_MASK,
            },
            {
              label: "Joined",
              value: `${formatCivil(teacher.joining_date as CivilDate, "long")} · ${tenureLabel(teacher.joining_date, today)}`,
            },
            {
              label: "Prior experience",
              value:
                teacher.experience_years == null
                  ? null
                  : `${teacher.experience_years} year${teacher.experience_years === 1 ? "" : "s"}`,
            },
            ...(canEdit
              ? [
                  {
                    label: "Current salary",
                    value: formatPKR(BigInt(teacher.monthly_salary_paisa || "0")),
                  },
                ]
              : []),
            { label: "Address", value: teacher.address },
          ]}
        />
      ),
    },
    {
      value: "qualifications",
      label: "Qualifications",
      content: (
        <QualificationsTab db={db} teacherId={teacher.id} canEdit={canEdit} />
      ),
    },
    {
      value: "assignments",
      label: "Assignments",
      content: <AssignmentsTab db={db} teacherId={teacher.id} />,
    },
    {
      value: "salary",
      label: "Salary",
      hidden: !canEdit,
      content: <SalaryTab db={db} teacher={teacher} today={today} />,
    },
    {
      value: "documents",
      label: "Documents",
      content: <DocumentsTab />,
    },
    {
      value: "notes",
      label: "Notes",
      hidden: !canEdit,
      content: <NotesTab db={db} teacherId={teacher.id} />,
    },
  ];

  const statusMenu = canEdit ? (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" disabled={!online}>
                Change status <ChevronDownIcon />
              </Button>
            </DropdownMenuTrigger>
          </span>
        </TooltipTrigger>
        {!online ? (
          <TooltipContent>Requires connection</TooltipContent>
        ) : null}
      </Tooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Employment status</DropdownMenuLabel>
        {teacher.employment_status !== "active" ? (
          <DropdownMenuItem onSelect={() => setStatusTarget("active")}>
            <UndoIcon /> Return to active
          </DropdownMenuItem>
        ) : null}
        {teacher.employment_status === "active" ? (
          <DropdownMenuItem onSelect={() => setStatusTarget("on_leave")}>
            <PlaneIcon /> Mark on leave
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => setStatusTarget("resigned")}
        >
          <UserXIcon /> Resigned…
        </DropdownMenuItem>
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => setStatusTarget("terminated")}
        >
          <BanIcon /> Terminated…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  return (
    <>
      <DetailShell
        title={teacher.full_name}
        subtitle={[teacher.employee_no, `joined ${formatCivil(teacher.joining_date as CivilDate, "medium")}`]
          .filter(Boolean)
          .join(" · ")}
        status={
          <span className="flex items-center gap-2">
            <EmploymentStatusBadge status={teacher.employment_status} />
            <RecordSyncChip entityId={teacher.id} row={teacher} />
          </span>
        }
        backHref="/teachers"
        actions={
          canEdit ? (
            <>
              <Button variant="outline" onClick={() => setEditOpen(true)}>
                <PencilIcon /> Edit profile
              </Button>
              {statusMenu}
            </>
          ) : undefined
        }
        tabs={tabs}
      />

      {canEdit ? (
        <ProfileEditSheet
          open={editOpen}
          onOpenChange={setEditOpen}
          db={db}
          teacher={teacher}
        />
      ) : null}
      {statusTarget !== null ? (
        <StatusChangeDialog
          open
          onOpenChange={(open) => {
            if (!open) setStatusTarget(null);
          }}
          teacherId={teacher.id}
          teacherName={teacher.full_name}
          target={statusTarget}
          assignmentCount={assignmentCount ?? 0}
          today={today}
        />
      ) : null}
    </>
  );
}
