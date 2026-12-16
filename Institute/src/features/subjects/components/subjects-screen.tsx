"use client";

import type { ColumnDef } from "@tanstack/react-table";
import {
  BookOpenIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import {
  DataTable,
  DataTableColumnHeader,
  syncChipColumn,
} from "@/components/data-table";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { ActionResult } from "@/lib/result";
import { useSyncContext } from "@/offline/use-sync";

import { deleteSubjectAction, endAssignmentAction } from "../actions";
import {
  useAssignmentCounts,
  useDefaultBatchId,
  useOfflineDb,
  useStructure,
  useSubjectAssignments,
  useSubjects,
  useTeachers,
} from "../hooks/use-subjects";
import type { AssignmentView, SubjectRow } from "../types";
import { AssignTeacherDialog } from "./assign-teacher-dialog";
import { SubjectFormDialog } from "./subject-form-dialog";

interface SubjectTableRow extends SubjectRow {
  assignmentCount: number;
  [key: string]: unknown;
}

/**
 * /subjects — subject catalog (offline CRUD via master.*) and the
 * teacher-assignment matrix per batch (07 §2.2): subject rows × assignments
 * with section scope. Assignment writes are online-only Server Actions that
 * re-scope the affected teacher's devices.
 */
export function SubjectsScreen() {
  const db = useOfflineDb();
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const confirm = useConfirm();

  const canCreate = usePermission("subjects:create");
  const canUpdate = usePermission("subjects:update");
  const canDelete = usePermission("subjects:delete");

  const subjects = useSubjects(db);
  const teachers = useTeachers(db);
  const structure = useStructure(db);
  const counts = useAssignmentCounts(db);

  const defaultBatchId = useDefaultBatchId(db);
  const [batchChoice, setBatchChoice] = React.useState<string>();
  const batchId = batchChoice ?? defaultBatchId;
  const matrix = useSubjectAssignments(db, batchId);

  const [subjectDialog, setSubjectDialog] = React.useState<{
    open: boolean;
    editing?: SubjectRow;
  }>({ open: false });
  const [assignFor, setAssignFor] = React.useState<SubjectRow>();

  const runAction = React.useCallback(
    async (label: string, action: () => Promise<ActionResult<unknown>>) => {
      const result = await action();
      if (result.ok) {
        toast.success(label);
        void sync?.client.syncNow();
      } else {
        toast.error(result.error.error.message, {
          description: result.error.error.code,
        });
      }
    },
    [sync],
  );

  const onDeleteSubject = React.useCallback(
    async (subject: SubjectRow) => {
      const confirmed = await confirm({
        title: `Delete ${subject.name}?`,
        description:
          "Only possible while nothing references it (no student subject " +
          "choices, assignments, timetable slots or question bank content). " +
          "If it is in use, rename it instead.",
        confirmLabel: "Delete subject",
        destructive: true,
      });
      if (!confirmed) return;
      await runAction(`${subject.name} deleted`, () =>
        deleteSubjectAction({ subjectId: subject.id }),
      );
    },
    [confirm, runAction],
  );

  const onEndAssignment = React.useCallback(
    async (view: AssignmentView) => {
      const confirmed = await confirm({
        title: `End ${view.teacherName}'s assignment?`,
        description:
          `${view.className} ${view.sectionName} — the group leaves the ` +
          "teacher's device on their next sync. Attendance and marks history " +
          "stay intact.",
        confirmLabel: "End assignment",
        destructive: true,
      });
      if (!confirmed) return;
      await runAction("Assignment ended", () =>
        endAssignmentAction({ assignmentId: view.assignment.id }),
      );
    },
    [confirm, runAction],
  );

  const tableRows: SubjectTableRow[] | undefined = React.useMemo(
    () =>
      subjects?.map((subject) => ({
        ...subject,
        assignmentCount: counts?.get(subject.id) ?? 0,
      })),
    [subjects, counts],
  );

  const columns = React.useMemo<ColumnDef<SubjectTableRow, never>[]>(() => {
    const defs: ColumnDef<SubjectTableRow, never>[] = [
      syncChipColumn<SubjectTableRow>(),
      {
        accessorKey: "name",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Subject" />
        ),
        cell: ({ row }) => (
          <span className="font-medium">{row.original.name}</span>
        ),
      },
      {
        accessorKey: "code",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Code" />
        ),
        cell: ({ row }) => <Badge variant="outline">{row.original.code}</Badge>,
      },
      {
        accessorKey: "assignmentCount",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Assignments" />
        ),
        cell: ({ row }) => (
          <span className="text-sm tabular-nums text-muted-foreground">
            {row.original.assignmentCount}
          </span>
        ),
      },
    ];
    if (canUpdate || canDelete) {
      defs.push({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label={`Actions for ${row.original.name}`}
              >
                <MoreHorizontalIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canUpdate ? (
                <DropdownMenuItem
                  onSelect={() =>
                    setSubjectDialog({ open: true, editing: row.original })
                  }
                >
                  <PencilIcon aria-hidden="true" /> Edit
                </DropdownMenuItem>
              ) : null}
              {canDelete ? (
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!online}
                  onSelect={() => void onDeleteSubject(row.original)}
                >
                  <Trash2Icon aria-hidden="true" />
                  {online ? "Delete" : "Delete (requires connection)"}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      });
    }
    return defs;
  }, [canUpdate, canDelete, online, onDeleteSubject]);

  const liveBatches = structure?.batches ?? [];

  return (
    <>
      <PageHeader
        title="Subjects"
        description="The subject catalog and who teaches what, per batch."
        actions={
          canCreate ? (
            <Button onClick={() => setSubjectDialog({ open: true })}>
              <PlusIcon aria-hidden="true" /> Add subject
            </Button>
          ) : undefined
        }
      />

      <Tabs defaultValue="catalog">
        <TabsList>
          <TabsTrigger value="catalog">Subjects</TabsTrigger>
          <TabsTrigger value="assignments">Teacher assignments</TabsTrigger>
        </TabsList>

        <TabsContent value="catalog" className="pt-3">
          <DataTable<SubjectTableRow>
            columns={columns}
            data={tableRows}
            searchableKeys={["name", "code"]}
            searchPlaceholder="Search subjects…"
            emptyState={
              <EmptyState
                icon={BookOpenIcon}
                title="No subjects yet"
                description="Add your first subject — it becomes available across every class."
                action={
                  canCreate ? (
                    <Button onClick={() => setSubjectDialog({ open: true })}>
                      <PlusIcon aria-hidden="true" /> Add subject
                    </Button>
                  ) : undefined
                }
              />
            }
          />
        </TabsContent>

        <TabsContent value="assignments" className="flex flex-col gap-3 pt-3">
          <div className="flex items-center gap-2">
            <Select
              value={batchId ?? ""}
              onValueChange={setBatchChoice}
              disabled={liveBatches.length === 0}
            >
              <SelectTrigger className="w-44" aria-label="Batch">
                <SelectValue placeholder="Batch" />
              </SelectTrigger>
              <SelectContent>
                {liveBatches.map((batch) => (
                  <SelectItem key={batch.id} value={batch.id}>
                    {batch.name}
                    {batch.status === "closed" ? " (closed)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!online ? (
              <Badge variant="secondary">
                Viewing offline — assignment changes need a connection
              </Badge>
            ) : null}
          </div>

          {matrix === undefined ? (
            <PageSkeleton />
          ) : matrix.length === 0 ? (
            <EmptyState
              icon={BookOpenIcon}
              title="No subjects yet"
              description="Add subjects first, then assign teachers per section here."
            />
          ) : (
            <div className="flex flex-col divide-y rounded-md border">
              {matrix.map((row) => (
                <div
                  key={row.subject.id}
                  className="flex flex-wrap items-center gap-2 px-3 py-2.5"
                >
                  <div className="w-40 shrink-0">
                    <p className="text-sm font-medium">{row.subject.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {row.subject.code}
                    </p>
                  </div>
                  <div className="flex flex-1 flex-wrap items-center gap-1.5">
                    {row.assignments.length === 0 ? (
                      <span className="text-sm text-muted-foreground">
                        No teacher assigned
                      </span>
                    ) : (
                      row.assignments.map((view) => (
                        <Badge
                          key={view.assignment.id}
                          variant="secondary"
                          className="gap-1"
                        >
                          {view.teacherName} — {view.className}{" "}
                          {view.sectionName}
                          {canUpdate ? (
                            <button
                              type="button"
                              aria-label={`End assignment: ${view.teacherName}, ${view.className} ${view.sectionName}`}
                              disabled={!online}
                              title={
                                online ? undefined : "Requires connection"
                              }
                              onClick={() => void onEndAssignment(view)}
                              className="ms-0.5 rounded-full p-0.5 hover:bg-background hover:text-destructive disabled:opacity-40"
                            >
                              <XIcon className="size-3" aria-hidden="true" />
                            </button>
                          ) : null}
                        </Badge>
                      ))
                    )}
                    {canUpdate ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-muted-foreground"
                        disabled={!online || batchId === undefined}
                        title={online ? undefined : "Requires connection"}
                        onClick={() => setAssignFor(row.subject)}
                      >
                        <PlusIcon className="size-3.5" aria-hidden="true" />
                        Assign
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <SubjectFormDialog
        db={db}
        open={subjectDialog.open}
        onOpenChange={(open) =>
          setSubjectDialog((state) => ({ ...state, open }))
        }
        {...(subjectDialog.editing !== undefined
          ? { editing: subjectDialog.editing }
          : {})}
        existing={subjects ?? []}
      />
      <AssignTeacherDialog
        open={assignFor !== undefined}
        onOpenChange={(open) => {
          if (!open) setAssignFor(undefined);
        }}
        subject={assignFor}
        batchId={batchId}
        teachers={teachers ?? []}
        classes={structure?.classes ?? []}
        sections={structure?.sections ?? []}
        onAssigned={() => void sync?.client.syncNow()}
      />
    </>
  );
}
