"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { PlusIcon, UsersIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";

import {
  DataTable,
  DataTableColumnHeader,
  syncChipColumn,
} from "@/components/data-table";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatPkPhone } from "@/components/forms";
import { formatCivil, type CivilDate } from "@/lib/dates";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";

import { useOfflineDb, useTeachers } from "../hooks";
import { e164ToLocalPhone, EMPLOYMENT_STATUS_LABEL } from "../schemas";
import type { TeacherRow } from "../types";
import { EmploymentStatusBadge } from "./employment-status-badge";
import { NewTeacherSheet } from "./new-teacher-sheet";

/** List row: mirror row + derived searchable phone text. */
interface TeacherListRow extends TeacherRow {
  phone_display: string;
}

const COLUMNS: ColumnDef<TeacherListRow, never>[] = [
  syncChipColumn<TeacherListRow>(),
  {
    accessorKey: "full_name",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Name" />
    ),
    cell: ({ row }) => (
      <span className="font-medium">{row.original.full_name}</span>
    ),
  },
  {
    accessorKey: "employee_no",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Employee #" />
    ),
    cell: ({ row }) => (
      <span className="font-mono text-xs">
        {row.original.employee_no ?? "—"}
      </span>
    ),
  },
  {
    accessorKey: "phone_display",
    header: "Phone",
    enableSorting: false,
    cell: ({ row }) =>
      row.original.phone_display === "" ? (
        <span className="text-muted-foreground">—</span>
      ) : (
        <span className="tabular-nums">{row.original.phone_display}</span>
      ),
  },
  {
    accessorKey: "joining_date",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Joined" />
    ),
    cell: ({ row }) =>
      formatCivil(row.original.joining_date as CivilDate, "medium"),
  },
  {
    accessorKey: "employment_status",
    header: "Status",
    enableSorting: false,
    cell: ({ row }) => (
      <EmploymentStatusBadge status={row.original.employment_status} />
    ),
  },
];

type StatusFilter = "all" | TeacherRow["employment_status"];

/**
 * /teachers — Class-B offline list (07 §4.2): the Dexie mirror is the read
 * path (admin: full bucket; a receptionist's bucket carries no teacher rows
 * per the sync spec — they see the empty directory note). Search-first,
 * status-filtered, row click opens the profile.
 */
export function TeachersScreen() {
  const router = useRouter();
  const db = useOfflineDb();
  const teachers = useTeachers(db);
  const online = useOnlineStatus();
  const canCreate = usePermission("teachers:create");

  const [status, setStatus] = React.useState<StatusFilter>("all");
  const [sheetOpen, setSheetOpen] = React.useState(false);

  const rows = React.useMemo<TeacherListRow[] | undefined>(
    () =>
      teachers
        ?.filter((row) => status === "all" || row.employment_status === status)
        .map((row) => ({
          ...row,
          phone_display:
            row.phone_e164 == null
              ? ""
              : formatPkPhone(e164ToLocalPhone(row.phone_e164)),
        })),
    [teachers, status],
  );

  const newTeacherButton = canCreate ? (
    online ? (
      <Button onClick={() => setSheetOpen(true)}>
        <PlusIcon /> New teacher
      </Button>
    ) : (
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <Button disabled>
              <PlusIcon /> New teacher
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>
          Requires connection — the employee number is issued by the server.
        </TooltipContent>
      </Tooltip>
    )
  ) : null;

  return (
    <>
      <PageHeader
        title="Teachers"
        description="Profiles, qualifications, assignments, and salary terms."
        actions={newTeacherButton}
      />
      {db === null ? (
        <PageSkeleton statCards={0} table tableRows={8} />
      ) : (
        <DataTable<TeacherListRow>
          columns={COLUMNS}
          data={rows}
          searchableKeys={["full_name", "employee_no", "phone_display"]}
          searchPlaceholder="Search name, employee #, phone…  ( / )"
          onRowClick={(row) => router.push(`/teachers/${row.id}`)}
          initialSorting={[{ id: "full_name", desc: false }]}
          toolbar={
            <Select
              value={status}
              onValueChange={(value) => setStatus(value as StatusFilter)}
            >
              <SelectTrigger className="w-36" aria-label="Filter by status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                {Object.entries(EMPLOYMENT_STATUS_LABEL).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
          emptyState={
            <EmptyState
              icon={UsersIcon}
              title={
                status === "all"
                  ? "No teachers yet"
                  : `No ${EMPLOYMENT_STATUS_LABEL[status].toLowerCase()} teachers`
              }
              description={
                canCreate
                  ? "Add your first teacher to start assigning subjects and marking staff attendance."
                  : "Teacher profiles appear here once an administrator adds them."
              }
              action={status === "all" ? newTeacherButton : undefined}
            />
          }
        />
      )}
      <NewTeacherSheet open={sheetOpen} onOpenChange={setSheetOpen} online={online} />
    </>
  );
}
