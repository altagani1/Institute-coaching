"use client";

import { ArrowLeftIcon, WifiOffIcon, XIcon } from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { ComboBox } from "@/components/forms";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import { useSyncContext } from "@/offline/use-sync";

import { removeScheduleSlotAction } from "../actions";
import {
  useAssignmentRows,
  useBatches,
  useClasses,
  useCurrentBatchId,
  useOfflineDb,
  useSchedules,
  useSections,
  useSubjectRows,
  useTeacherRows,
} from "../hooks/use-structure";
import { wireTimeToClock, type ScheduleRow } from "../types";
import { SlotDialog, type SlotDialogTarget } from "./slot-dialog";
import { TimetableGrid, type Period } from "./timetable-grid";

const DAY_NAMES = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

/**
 * /classes/timetable — week grid per section with a teacher weekly view
 * toggle (07 §1.2). Viewing is offline (pull-only mirror); EDITS are
 * online-only Server Actions (07 §1.5) — the assign/remove affordances
 * disable with a "Requires connection" hint when offline.
 */
export function TimetableScreen() {
  const db = useOfflineDb();
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const confirm = useConfirm();
  const canEdit = usePermission("classes:update");
  const canDelete = usePermission("classes:delete");

  const batches = useBatches(db);
  const currentBatchId = useCurrentBatchId(db);
  const [batchChoice, setBatchChoice] = React.useState<string>();
  const batchId = batchChoice ?? currentBatchId;

  const classes = useClasses(db);
  const sections = useSections(db);
  const subjects = useSubjectRows(db);
  const teachers = useTeacherRows(db);
  const assignments = useAssignmentRows(db, batchId);
  const slots = useSchedules(db, batchId);

  const [view, setView] = React.useState<"section" | "teacher">("section");
  const [classId, setClassId] = React.useState<string>();
  const [sectionChoice, setSectionChoice] = React.useState<string>();
  const [teacherId, setTeacherId] = React.useState<string>();

  const classSections = React.useMemo(
    () => (sections ?? []).filter((section) => section.class_id === classId),
    [sections, classId],
  );

  // Derived, never reset in an effect: a section choice outside the selected
  // class simply stops applying.
  const sectionId = classSections.some((s) => s.id === sectionChoice)
    ? sectionChoice
    : undefined;

  const visibleSlots = React.useMemo(() => {
    const all = slots ?? [];
    if (view === "teacher") {
      return teacherId === undefined
        ? []
        : all.filter((slot) => slot.teacher_id === teacherId);
    }
    return classId === undefined || sectionId === undefined
      ? []
      : all.filter(
          (slot) => slot.class_id === classId && slot.section_id === sectionId,
        );
  }, [slots, view, classId, sectionId, teacherId]);

  const [slotTarget, setSlotTarget] = React.useState<SlotDialogTarget>();

  const subjectName = React.useCallback(
    (id: string) => subjects?.find((row) => row.id === id)?.name ?? "Subject",
    [subjects],
  );
  const teacherName = React.useCallback(
    (id: string | null) =>
      id === null
        ? undefined
        : (teachers?.find((row) => row.id === id)?.full_name ?? "Teacher"),
    [teachers],
  );
  const groupLabel = React.useCallback(
    (slot: ScheduleRow) => {
      const klass = classes?.find((row) => row.id === slot.class_id);
      const section = sections?.find((row) => row.id === slot.section_id);
      return `${klass?.name ?? ""} ${section?.name ?? ""}`.trim();
    },
    [classes, sections],
  );

  const onRemoveSlot = React.useCallback(
    async (slot: ScheduleRow) => {
      const confirmed = await confirm({
        title: "Remove this period?",
        description: `${subjectName(slot.subject_id)} · ${DAY_NAMES[slot.day_of_week - 1]} ${wireTimeToClock(slot.start_time)}–${wireTimeToClock(slot.end_time)}. The slot is removed from the printed timetable too.`,
        confirmLabel: "Remove period",
        destructive: true,
      });
      if (!confirmed) return;
      const result = await removeScheduleSlotAction({ slotId: slot.id });
      if (result.ok) {
        toast.success("Period removed");
        void sync?.client.syncNow();
      } else {
        toast.error(result.error.error.message, {
          description: result.error.error.code,
        });
      }
    },
    [confirm, subjectName, sync],
  );

  const editable = canEdit && online && view === "section";
  const selectedBatch = (batches ?? []).find((batch) => batch.id === batchId);
  const batchClosed = selectedBatch?.status === "closed";

  const onEmptyCellClick = React.useCallback(
    (day: number, period: Period) => {
      if (classId === undefined || sectionId === undefined || batchId === undefined) {
        return;
      }
      setSlotTarget({
        classId,
        sectionId,
        batchId,
        dayOfWeek: day,
        startTime: period.start,
        endTime: period.end,
      });
    },
    [classId, sectionId, batchId],
  );

  const contextLabel = React.useMemo(() => {
    if (slotTarget === undefined) return "";
    const klass = classes?.find((row) => row.id === slotTarget.classId);
    const section = sections?.find((row) => row.id === slotTarget.sectionId);
    return `${klass?.name ?? ""} ${section?.name ?? ""} · ${DAY_NAMES[slotTarget.dayOfWeek - 1]} ${slotTarget.startTime}–${slotTarget.endTime}`;
  }, [slotTarget, classes, sections]);

  const ready =
    view === "teacher"
      ? teacherId !== undefined
      : classId !== undefined && sectionId !== undefined;

  return (
    <>
      <PageHeader
        title="Timetable"
        description={
          canEdit
            ? "Click an empty cell to assign a subject and teacher. Edits require a connection."
            : "Weekly periods per section."
        }
        actions={
          <>
            {!online ? (
              <Badge variant="secondary" className="gap-1">
                <WifiOffIcon className="size-3" aria-hidden="true" />
                Viewing offline
              </Badge>
            ) : null}
            <Button variant="outline" asChild>
              <Link href="/classes">
                <ArrowLeftIcon aria-hidden="true" /> Classes
              </Link>
            </Button>
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2 pb-4">
        <Tabs
          value={view}
          onValueChange={(value) => setView(value as "section" | "teacher")}
        >
          <TabsList>
            <TabsTrigger value="section">By section</TabsTrigger>
            <TabsTrigger value="teacher">By teacher</TabsTrigger>
          </TabsList>
        </Tabs>
        <Select
          value={batchId ?? ""}
          onValueChange={setBatchChoice}
          disabled={(batches ?? []).length === 0}
        >
          <SelectTrigger className="w-40" aria-label="Batch">
            <SelectValue placeholder="Batch" />
          </SelectTrigger>
          <SelectContent>
            {(batches ?? []).map((batch) => (
              <SelectItem key={batch.id} value={batch.id}>
                {batch.name}
                {batch.status === "closed" ? " (closed)" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {view === "section" ? (
          <>
            <div className="w-40">
              <ComboBox
                options={(classes ?? []).map((klass) => ({
                  value: klass.id,
                  label: klass.name,
                }))}
                value={classId}
                onValueChange={setClassId}
                placeholder="Class"
              />
            </div>
            <div className="w-40">
              <ComboBox
                options={classSections.map((section) => ({
                  value: section.id,
                  label: `Section ${section.name}`,
                }))}
                value={sectionId}
                onValueChange={setSectionChoice}
                placeholder="Section"
                disabled={classId === undefined}
              />
            </div>
          </>
        ) : (
          <div className="w-56">
            <ComboBox
              options={(teachers ?? []).map((teacher) => ({
                value: teacher.id,
                label: teacher.full_name,
              }))}
              value={teacherId}
              onValueChange={setTeacherId}
              placeholder="Teacher"
            />
          </div>
        )}
        {batchClosed ? (
          <Badge variant="secondary">Batch closed — timetable frozen</Badge>
        ) : null}
      </div>

      {!ready ? (
        <EmptyState
          title={
            view === "section"
              ? "Pick a class and section"
              : "Pick a teacher"
          }
          description={
            view === "section"
              ? "The weekly grid for that section renders instantly from this device."
              : "See every period the teacher covers across all sections."
          }
        />
      ) : (
        <TimetableGrid
          slots={visibleSlots}
          loading={slots === undefined}
          {...(editable && !batchClosed ? { onEmptyCellClick } : {})}
          renderSlot={(slot) => (
            <div className="group relative flex h-full min-h-12 flex-col rounded-sm bg-accent/60 p-1.5 text-xs">
              <span className="font-medium">{subjectName(slot.subject_id)}</span>
              <span className="text-muted-foreground">
                {view === "teacher"
                  ? groupLabel(slot)
                  : (teacherName(slot.teacher_id) ?? "No teacher — gap")}
                {slot.room !== null && slot.room !== "" ? ` · ${slot.room}` : ""}
              </span>
              {canDelete && online && !batchClosed ? (
                <button
                  type="button"
                  aria-label="Remove period"
                  onClick={() => void onRemoveSlot(slot)}
                  className="absolute end-1 top-1 hidden rounded-sm p-0.5 text-muted-foreground hover:bg-background hover:text-destructive group-hover:block"
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          )}
        />
      )}

      <SlotDialog
        open={slotTarget !== undefined}
        onOpenChange={(open) => {
          if (!open) setSlotTarget(undefined);
        }}
        target={slotTarget}
        contextLabel={contextLabel}
        subjects={subjects ?? []}
        teachers={teachers ?? []}
        assignments={assignments ?? []}
        onPlaced={() => void sync?.client.syncNow()}
      />
    </>
  );
}
