"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { CalendarPlusIcon, ClipboardListIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";

import { DataTable } from "@/components/data-table/data-table";
import { DataTableColumnHeader } from "@/components/data-table/column-header";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCivil, isValidCivilDate } from "@/lib/dates";
import { usePermission } from "@/hooks/use-permission";
import { useSyncContext } from "@/offline/use-sync";

import { useSessionList, useTestSessionsScope, type SessionListRow } from "../hooks";
import { SessionFormDialog } from "./session-form-dialog";

/**
 * `/test-sessions` (08 §5.2): the sessions DataTable → session detail.
 * Reads the mirror (offline-viewable); creation is an online Server Action
 * followed by `syncNow()` so the new row lands in the mirror promptly.
 */

const TYPE_LABEL: Record<string, string> = {
  monthly: "Monthly",
  mid_term: "Mid-term",
  final: "Final",
  custom: "Custom",
};

export function sessionStatusVariant(
  status: string,
): "default" | "secondary" | "outline" {
  if (status === "published") return "default";
  if (status === "draft") return "outline";
  return "secondary";
}

function dateRange(row: SessionListRow): string {
  const start = isValidCivilDate(row.startDate)
    ? formatCivil(row.startDate, "medium")
    : row.startDate;
  const end = isValidCivilDate(row.endDate)
    ? formatCivil(row.endDate, "medium")
    : row.endDate;
  return `${start} – ${end}`;
}

const columns: ColumnDef<SessionListRow, never>[] = [
  {
    accessorKey: "name",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Session" />,
    cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
  },
  {
    accessorKey: "sessionType",
    header: "Type",
    cell: ({ row }) => TYPE_LABEL[row.original.sessionType] ?? row.original.sessionType,
  },
  {
    accessorKey: "startDate",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Dates" />,
    cell: ({ row }) => (
      <span className="text-muted-foreground">{dateRange(row.original)}</span>
    ),
  },
  {
    accessorKey: "testCount",
    header: "Tests",
    cell: ({ row }) => row.original.testCount,
  },
  {
    accessorKey: "status",
    header: "Status",
    cell: ({ row }) => (
      <Badge variant={sessionStatusVariant(row.original.status)}>
        {row.original.status}
      </Badge>
    ),
  },
];

export function TestSessionsScreen() {
  const scope = useTestSessionsScope();
  const sync = useSyncContext();
  const router = useRouter();
  const sessions = useSessionList(scope?.db);
  const canCreate = usePermission("test-sessions:create");
  const [createOpen, setCreateOpen] = React.useState(false);

  return (
    <>
      <DataTable<SessionListRow>
        columns={columns}
        data={sessions}
        searchableKeys={["name", "sessionType", "status"]}
        searchPlaceholder="Search sessions…"
        initialSorting={[{ id: "startDate", desc: true }]}
        onRowClick={(row) => router.push(`/test-sessions/${row.id}`)}
        toolbar={
          canCreate ? (
            <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
              <CalendarPlusIcon /> New session
            </Button>
          ) : undefined
        }
        emptyState={
          <EmptyState
            icon={ClipboardListIcon}
            title="No test sessions yet"
            description="Create a session (e.g. “August Monthly Test”), then schedule its tests per class."
          />
        }
      />
      <SessionFormDialog
        db={scope?.db ?? null}
        open={createOpen}
        onOpenChange={setCreateOpen}
        teacherRole={scope?.role === "teacher"}
        onCreated={(sessionId) => {
          void sync?.client.syncNow(); // pull the new session into the mirror
          router.push(`/test-sessions/${sessionId}`);
        }}
      />
    </>
  );
}
