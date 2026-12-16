"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { ComboBox, FormDialog, FormRow } from "@/components/forms";
import { Checkbox } from "@/components/ui/checkbox";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { newId } from "@/lib/ids";

import { placeScheduleSlotAction } from "../actions";
import { clockTimeSchema } from "../schemas";
import type { AssignmentRow, SubjectRow, TeacherRow } from "../types";

/**
 * Assign a subject + teacher to an empty timetable cell — ONLINE-ONLY Server
 * Action (07 §1.5: slot placement needs the clash check against current
 * state). Conflict answers surface as friendly form errors: the service's
 * `CLS_TEACHER_SLOT_CLASH` message says who is double-booked and where. The
 * assignment hint (07 §1.2c) is precomputed from the mirror; substitute
 * periods opt in explicitly.
 */

const slotFormSchema = z
  .object({
    subjectId: z.uuid({ error: "Pick a subject" }),
    teacherId: z.union([z.uuid(), z.literal("")]),
    startTime: clockTimeSchema,
    endTime: clockTimeSchema,
    room: z.string().trim().max(100),
    allowUnassignedTeacher: z.boolean(),
  })
  .refine((value) => value.startTime < value.endTime, {
    message: "End time must be after the start time",
    path: ["endTime"],
  });
type SlotFormInput = z.infer<typeof slotFormSchema>;

export interface SlotDialogTarget {
  classId: string;
  sectionId: string;
  batchId: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
}

export function SlotDialog({
  open,
  onOpenChange,
  target,
  contextLabel,
  subjects,
  teachers,
  assignments,
  onPlaced,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: SlotDialogTarget | undefined;
  /** e.g. "9th A · Monday". */
  contextLabel: string;
  subjects: SubjectRow[];
  teachers: TeacherRow[];
  /** Live assignments of the target batch (assignment hints). */
  assignments: AssignmentRow[];
  onPlaced: () => void;
}) {
  const form = useForm<SlotFormInput>({
    resolver: zodResolver(slotFormSchema),
    defaultValues: {
      subjectId: "",
      teacherId: "",
      startTime: "08:00",
      endTime: "08:45",
      room: "",
      allowUnassignedTeacher: false,
    },
  });

  React.useEffect(() => {
    if (open && target !== undefined) {
      form.reset({
        subjectId: "",
        teacherId: "",
        startTime: target.startTime,
        endTime: target.endTime,
        room: "",
        allowUnassignedTeacher: false,
      });
    }
  }, [open, target, form]);

  const subjectId = useWatch({ control: form.control, name: "subjectId" });
  const teacherId = useWatch({ control: form.control, name: "teacherId" });

  const isAssigned = React.useCallback(
    (candidateTeacherId: string, candidateSubjectId: string): boolean =>
      target !== undefined &&
      assignments.some(
        (row) =>
          row.teacher_id === candidateTeacherId &&
          row.subject_id === candidateSubjectId &&
          row.class_id === target.classId &&
          row.section_id === target.sectionId,
      ),
    [assignments, target],
  );

  const teacherUnassigned =
    teacherId !== "" && subjectId !== "" && !isAssigned(teacherId, subjectId);

  return (
    <FormDialog<SlotFormInput, unknown>
      open={open}
      onOpenChange={onOpenChange}
      title="Assign period"
      description={contextLabel}
      form={form}
      submitLabel="Place on timetable"
      onSubmit={async (values) => {
        if (target === undefined) return undefined;
        return placeScheduleSlotAction({
          slotId: newId(),
          classId: target.classId,
          sectionId: target.sectionId,
          batchId: target.batchId,
          dayOfWeek: target.dayOfWeek,
          subjectId: values.subjectId,
          ...(values.teacherId === "" ? {} : { teacherId: values.teacherId }),
          startTime: values.startTime,
          endTime: values.endTime,
          ...(values.room === "" ? {} : { room: values.room }),
          ...(values.allowUnassignedTeacher
            ? { allowUnassignedTeacher: true }
            : {}),
        });
      }}
      onSuccess={() => {
        toast.success("Period placed");
        onPlaced();
      }}
    >
      <FormField
        control={form.control}
        name="subjectId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Subject</FormLabel>
            <FormControl>
              <ComboBox
                options={subjects.map((subject) => ({
                  value: subject.id,
                  label: subject.name,
                  keywords: [subject.code],
                }))}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
                placeholder="Pick a subject"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="teacherId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Teacher (optional)</FormLabel>
            <FormControl>
              <ComboBox
                options={teachers.map((teacher) => ({
                  value: teacher.id,
                  label:
                    subjectId !== "" && !isAssigned(teacher.id, subjectId)
                      ? `${teacher.full_name} · not assigned this subject`
                      : teacher.full_name,
                }))}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
                placeholder="Unassigned (gap)"
                clearable
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      {teacherUnassigned ? (
        <FormField
          control={form.control}
          name="allowUnassignedTeacher"
          render={({ field }) => (
            <FormItem className="flex flex-row items-start gap-2 rounded-md border border-status-late/40 bg-status-late/10 p-3">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={(checked) => field.onChange(checked === true)}
                />
              </FormControl>
              <div className="space-y-1 leading-none">
                <FormLabel>Place as substitute period</FormLabel>
                <p className="text-xs text-muted-foreground">
                  This teacher is not assigned this subject for this section.
                  Tick to place anyway.
                </p>
              </div>
            </FormItem>
          )}
        />
      ) : null}
      <FormRow>
        <FormField
          control={form.control}
          name="startTime"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Starts</FormLabel>
              <FormControl>
                <Input type="time" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="endTime"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Ends</FormLabel>
              <FormControl>
                <Input type="time" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="room"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Room (optional)</FormLabel>
            <FormControl>
              <Input placeholder="e.g. Room 3" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
