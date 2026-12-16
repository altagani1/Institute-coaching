"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { ComboBox, FormDialog } from "@/components/forms";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { newId } from "@/lib/ids";

import { assignTeacherAction } from "../actions";
import type { ClassRow, SectionRow, SubjectRow, TeacherRow } from "../types";

/**
 * Assign a teacher to (subject, class, section, batch) — ONLINE-ONLY Server
 * Action (03 §10.2): the write bumps the teacher's `sync_scope_versions`, so
 * their devices re-scope on the next pull. Pickers filter instantly over the
 * local mirror.
 */

const assignFormSchema = z.object({
  teacherId: z.uuid({ error: "Pick a teacher" }),
  classId: z.uuid({ error: "Pick a class" }),
  sectionId: z.uuid({ error: "Pick a section" }),
});
type AssignFormInput = z.infer<typeof assignFormSchema>;

export function AssignTeacherDialog({
  open,
  onOpenChange,
  subject,
  batchId,
  teachers,
  classes,
  sections,
  onAssigned,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subject: SubjectRow | undefined;
  batchId: string | undefined;
  teachers: TeacherRow[];
  classes: ClassRow[];
  sections: SectionRow[];
  onAssigned: () => void;
}) {
  const form = useForm<AssignFormInput>({
    resolver: zodResolver(assignFormSchema),
    defaultValues: { teacherId: "", classId: "", sectionId: "" },
  });

  React.useEffect(() => {
    if (open) form.reset({ teacherId: "", classId: "", sectionId: "" });
  }, [open, form]);

  const classId = useWatch({ control: form.control, name: "classId" });
  const classSections = sections.filter(
    (section) => section.class_id === classId,
  );

  return (
    <FormDialog<AssignFormInput, unknown>
      open={open}
      onOpenChange={onOpenChange}
      title={subject === undefined ? "Assign teacher" : `Assign ${subject.name}`}
      description="Assignments define which groups the teacher owns — rosters, attendance and marks entry follow this."
      form={form}
      submitLabel="Assign"
      onSubmit={async (values) => {
        if (subject === undefined || batchId === undefined) return undefined;
        return assignTeacherAction({
          assignmentId: newId(),
          teacherId: values.teacherId,
          subjectId: subject.id,
          classId: values.classId,
          sectionId: values.sectionId,
          batchId,
        });
      }}
      onSuccess={() => {
        toast.success("Teacher assigned", {
          description:
            "The teacher's devices pick up the new groups on their next sync.",
        });
        onAssigned();
      }}
    >
      <FormField
        control={form.control}
        name="teacherId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Teacher</FormLabel>
            <FormControl>
              <ComboBox
                options={teachers.map((teacher) => ({
                  value: teacher.id,
                  label: teacher.full_name,
                }))}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
                placeholder="Pick a teacher"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="classId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Class</FormLabel>
            <FormControl>
              <ComboBox
                options={classes.map((klass) => ({
                  value: klass.id,
                  label: klass.name,
                }))}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => {
                  field.onChange(value ?? "");
                  form.setValue("sectionId", "");
                }}
                placeholder="Pick a class"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="sectionId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Section</FormLabel>
            <FormControl>
              <ComboBox
                options={classSections.map((section) => ({
                  value: section.id,
                  label: `Section ${section.name}`,
                }))}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
                placeholder="Pick a section"
                disabled={classId === ""}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
