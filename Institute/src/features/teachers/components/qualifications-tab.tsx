"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { GraduationCapIcon, PlusIcon, Trash2Icon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { RecordSyncChip } from "@/components/data-table";
import { FormRow, FormSheet } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { Button } from "@/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useOnlineStatus } from "@/hooks/use-online-status";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";

import { deleteQualificationAction } from "../actions";
import { useTeacherQualifications } from "../hooks";
import {
  enqueueAddQualification,
  enqueueUpdateQualification,
} from "../mutations.offline";
import {
  qualificationFormSchema,
  type QualificationFormInput,
} from "../schemas";
import type { QualificationRow } from "../types";

/**
 * Qualifications CRUD (07 §4.3 `teacher_qualifications`): add/edit are
 * offline outbox mutations; DELETE is an online-only Server Action
 * (03 §10.2 — deletes are never offline), disabled offline with the
 * standard tooltip.
 */
export function QualificationsTab({
  db,
  teacherId,
  canEdit,
}: {
  db: OfflineDb;
  teacherId: string;
  canEdit: boolean;
}) {
  const rows = useTeacherQualifications(db, teacherId);
  const online = useOnlineStatus();
  const confirm = useConfirm();
  const sync = useSyncContext();
  const [editing, setEditing] = React.useState<QualificationRow | null>(null);
  const [sheetOpen, setSheetOpen] = React.useState(false);

  const openAdd = () => {
    setEditing(null);
    setSheetOpen(true);
  };
  const openEdit = (row: QualificationRow) => {
    setEditing(row);
    setSheetOpen(true);
  };

  const remove = async (row: QualificationRow) => {
    const confirmed = await confirm({
      title: `Remove "${row.degree}"?`,
      description: "This deletes the qualification from the teacher's record.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteQualificationAction({
      qualificationId: row.id,
      teacherId,
    });
    if (result.ok) {
      toast.success("Qualification removed");
      void sync?.client.syncNow();
    } else {
      toast.error(result.error.error.message, {
        description: result.error.error.code,
      });
    }
  };

  const addButton = canEdit ? (
    <Button size="sm" onClick={openAdd}>
      <PlusIcon /> Add qualification
    </Button>
  ) : null;

  return (
    <div className="flex flex-col gap-3">
      {rows !== undefined && rows.length > 0 && canEdit ? (
        <div className="flex justify-end">{addButton}</div>
      ) : null}

      {rows === undefined ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={GraduationCapIcon}
          title="No qualifications on file"
          description="Degrees and certifications added here appear on the teacher's profile and directory exports."
          action={addButton}
        />
      ) : (
        <div className="overflow-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <span className="sr-only">Sync</span>
                </TableHead>
                <TableHead>Degree</TableHead>
                <TableHead>Institution</TableHead>
                <TableHead>Year</TableHead>
                <TableHead>Grade</TableHead>
                {canEdit ? <TableHead className="w-10" /> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow
                  key={row.id}
                  className={canEdit ? "cursor-pointer" : undefined}
                  onClick={canEdit ? () => openEdit(row) : undefined}
                >
                  <TableCell>
                    <RecordSyncChip entityId={row.id} row={row} />
                  </TableCell>
                  <TableCell className="font-medium">{row.degree}</TableCell>
                  <TableCell>{row.institution ?? "—"}</TableCell>
                  <TableCell>{row.year_completed ?? "—"}</TableCell>
                  <TableCell>{row.grade ?? "—"}</TableCell>
                  {canEdit ? (
                    <TableCell onClick={(event) => event.stopPropagation()}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Remove ${row.degree}`}
                              disabled={!online}
                              onClick={() => void remove(row)}
                            >
                              <Trash2Icon />
                            </Button>
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          {online ? "Remove" : "Deleting requires connection"}
                        </TooltipContent>
                      </Tooltip>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <QualificationSheet
        key={editing?.id ?? "new"}
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        db={db}
        teacherId={teacherId}
        editing={editing}
      />
    </div>
  );
}

function QualificationSheet({
  open,
  onOpenChange,
  db,
  teacherId,
  editing,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  db: OfflineDb;
  teacherId: string;
  editing: QualificationRow | null;
}) {
  const form = useForm<QualificationFormInput>({
    resolver: zodResolver(qualificationFormSchema),
    values: {
      degree: editing?.degree ?? "",
      institution: editing?.institution ?? "",
      yearCompleted:
        editing?.year_completed == null ? "" : String(editing.year_completed),
      grade: editing?.grade ?? "",
    },
  });

  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title={editing === null ? "Add qualification" : "Edit qualification"}
      form={form}
      submitLabel="Save"
      onSubmit={async (values) => {
        if (editing === null) {
          await enqueueAddQualification(db, teacherId, values);
        } else {
          const dirty = form.formState.dirtyFields;
          await enqueueUpdateQualification(db, {
            qualificationId: editing.id,
            teacherId,
            baseVersion: editing.version,
            changes: {
              ...(dirty.degree ? { degree: values.degree } : {}),
              ...(dirty.institution ? { institution: values.institution } : {}),
              ...(dirty.yearCompleted
                ? { yearCompleted: values.yearCompleted }
                : {}),
              ...(dirty.grade ? { grade: values.grade } : {}),
            },
          });
        }
        toast.success("Saved on this device — will sync");
      }}
    >
      <FormField
        control={form.control}
        name="degree"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Degree</FormLabel>
            <FormControl>
              <Input placeholder="e.g. BSc Physics" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="institution"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Institution</FormLabel>
            <FormControl>
              <Input placeholder="e.g. Punjab University" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormRow>
        <FormField
          control={form.control}
          name="yearCompleted"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Year completed</FormLabel>
              <FormControl>
                <Input inputMode="numeric" placeholder="e.g. 2018" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="grade"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Grade / division</FormLabel>
              <FormControl>
                <Input placeholder="e.g. A / First division" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
    </FormSheet>
  );
}
