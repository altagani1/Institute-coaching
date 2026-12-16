"use client";

import { CalendarRangeIcon, PlusIcon, TableIcon } from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { ActionResult } from "@/lib/result";
import { useSyncContext } from "@/offline/use-sync";

import { deleteClassAction, deleteSectionAction } from "../actions";
import {
  useBatches,
  useClassStructure,
  useCurrentBatchId,
  useOfflineDb,
} from "../hooks/use-structure";
import type { ClassStructureRow, SectionRow, SectionSummary } from "../types";
import { ClassFormDialog } from "./class-form-dialog";
import { ClassesStructureTable } from "./classes-structure-table";
import { SectionFormDialog } from "./section-form-dialog";

/**
 * /classes — the single clear structure page (module spec): batch switcher
 * (defaults to the current session's batch), classes with sections inline
 * (capacity + enrolled from the mirror), add/edit via FormDialog (offline
 * outbox), deletes via online-only Server Actions behind plain-language
 * confirms.
 */
export function ClassesScreen() {
  const db = useOfflineDb();
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const confirm = useConfirm();

  const canEdit = usePermission("classes:update");
  const canCreate = usePermission("classes:create");
  const canDelete = usePermission("classes:delete");

  const batches = useBatches(db);
  const currentBatchId = useCurrentBatchId(db);
  const [batchId, setBatchId] = React.useState<string>();
  const effectiveBatchId = batchId ?? currentBatchId;

  const rows = useClassStructure(db, effectiveBatchId);

  const [classDialog, setClassDialog] = React.useState<{
    open: boolean;
    editing?: ClassStructureRow["klass"];
  }>({ open: false });
  const [sectionDialog, setSectionDialog] = React.useState<{
    open: boolean;
    classId: string;
    className: string;
    editing?: SectionRow;
    siblings: SectionRow[];
  }>({ open: false, classId: "", className: "", siblings: [] });

  const runDelete = React.useCallback(
    async (label: string, action: () => Promise<ActionResult<unknown>>) => {
      const result = await action();
      if (result.ok) {
        toast.success(label);
        void sync?.client.syncNow(); // pull the tombstones promptly
      } else {
        toast.error(result.error.error.message, {
          description: result.error.error.code,
        });
      }
    },
    [sync],
  );

  const onDeleteClass = React.useCallback(
    async (row: ClassStructureRow) => {
      const confirmed = await confirm({
        title: `Delete ${row.klass.name}?`,
        description:
          "The class, its sections, timetable slots and teacher assignments " +
          "will be removed. This is only possible while no students are " +
          "actively enrolled.",
        confirmLabel: "Delete class",
        destructive: true,
      });
      if (!confirmed) return;
      await runDelete(`${row.klass.name} deleted`, () =>
        deleteClassAction({ classId: row.klass.id }),
      );
    },
    [confirm, runDelete],
  );

  const onDeleteSection = React.useCallback(
    async (row: ClassStructureRow, summary: SectionSummary) => {
      const confirmed = await confirm({
        title: `Delete ${row.klass.name} ${summary.section.name}?`,
        description:
          "The section, its timetable slots and teacher assignments will be " +
          "removed. This is only possible while no students are actively " +
          "enrolled in it.",
        confirmLabel: "Delete section",
        destructive: true,
      });
      if (!confirmed) return;
      await runDelete(`Section ${summary.section.name} deleted`, () =>
        deleteSectionAction({ sectionId: summary.section.id }),
      );
    },
    [confirm, runDelete],
  );

  const liveBatches = (batches ?? []).filter((b) => b.deleted_at == null);

  return (
    <>
      <PageHeader
        title="Classes"
        description="Grade levels, sections and seat capacity."
        actions={
          <>
            <Select
              value={effectiveBatchId ?? ""}
              onValueChange={setBatchId}
              disabled={liveBatches.length === 0}
            >
              <SelectTrigger className="w-40" aria-label="Batch">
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
            <Button variant="outline" asChild>
              <Link href="/classes/sessions">
                <CalendarRangeIcon aria-hidden="true" /> Sessions & batches
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href="/classes/timetable">
                <TableIcon aria-hidden="true" /> Timetable
              </Link>
            </Button>
            {canCreate ? (
              <Button onClick={() => setClassDialog({ open: true })}>
                <PlusIcon aria-hidden="true" /> Add class
              </Button>
            ) : null}
          </>
        }
      />

      <ClassesStructureTable
        rows={rows}
        canEdit={canEdit}
        canDelete={canDelete}
        online={online}
        onAddClass={() => setClassDialog({ open: true })}
        onEditClass={(row) => setClassDialog({ open: true, editing: row.klass })}
        onDeleteClass={(row) => void onDeleteClass(row)}
        onAddSection={(row) =>
          setSectionDialog({
            open: true,
            classId: row.klass.id,
            className: row.klass.name,
            siblings: row.sections.map((s) => s.section),
          })
        }
        onEditSection={(row, summary) =>
          setSectionDialog({
            open: true,
            classId: row.klass.id,
            className: row.klass.name,
            editing: summary.section,
            siblings: row.sections.map((s) => s.section),
          })
        }
        onDeleteSection={(row, summary) => void onDeleteSection(row, summary)}
      />

      <ClassFormDialog
        db={db}
        open={classDialog.open}
        onOpenChange={(open) =>
          setClassDialog((state) => ({ ...state, open }))
        }
        {...(classDialog.editing !== undefined
          ? { editing: classDialog.editing }
          : {})}
        existing={(rows ?? []).map((row) => row.klass)}
      />
      <SectionFormDialog
        db={db}
        open={sectionDialog.open}
        onOpenChange={(open) =>
          setSectionDialog((state) => ({ ...state, open }))
        }
        classId={sectionDialog.classId}
        className={sectionDialog.className}
        {...(sectionDialog.editing !== undefined
          ? { editing: sectionDialog.editing }
          : {})}
        siblings={sectionDialog.siblings}
      />
    </>
  );
}
