"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { ComboBox, DatePicker, FormDialog, FormRow } from "@/components/forms";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { newId } from "@/lib/ids";
import type { OfflineDb } from "@/offline/db";

import { upsertTestAction } from "../actions";
import { upsertTestSchema } from "../schemas";
import {
  useClassOptions,
  useSectionOptions,
  useSubjectOptions,
  type SessionTestRow,
} from "../hooks";

/**
 * One cell of the session matrix (08 §5.2): create/edit a test for a
 * (subject, class, section?) group. Teacher defaults from
 * `teacher_assignments` server-side; `TST_DATE_CONFLICT` comes back as a
 * NON-BLOCKING warning toast.
 */

const formSchema = upsertTestSchema.omit({ batchId: true, teacherId: true, paperId: true });
type FormInput = z.infer<typeof formSchema>;

const ALL_SECTIONS = "__all__";

/** Portal scope-lock (07 §7): restricts pickers to the teacher's assigned
 * groups. UX only — the service re-authorizes via `teacher_assignments`. */
export interface TestScopeLock {
  classIds: readonly string[];
  /** Assigned section ids per class ("All sections" stays offered). */
  sectionIdsByClass: ReadonlyMap<string, readonly string[]>;
  /** Assigned subject ids per class. */
  subjectIdsByClass: ReadonlyMap<string, readonly string[]>;
}

export function TestFormDialog({
  db,
  open,
  onOpenChange,
  sessionId,
  editing,
  onSaved,
  scopeLock,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  /** Existing test when editing; undefined = create. */
  editing?: SessionTestRow | undefined;
  onSaved: () => void;
  /** Omitted = unrestricted pickers (admin session-detail usage). */
  scopeLock?: TestScopeLock | undefined;
}) {
  const classOptions = useClassOptions(db ?? undefined);
  const subjectOptions = useSubjectOptions(db ?? undefined);

  const blank = React.useCallback(
    (): FormInput =>
      editing === undefined
        ? {
            testId: newId(),
            testSessionId: sessionId,
            subjectId: "",
            classId: "",
            sectionId: null,
            testDate: "",
            durationMinutes: 60,
            totalMarks: 100,
            passingMarks: null,
          }
        : {
            testId: editing.id,
            testSessionId: sessionId,
            subjectId: editing.subjectId,
            classId: editing.classId,
            sectionId: editing.sectionId,
            testDate: editing.testDate,
            durationMinutes: editing.durationMinutes,
            totalMarks: editing.totalMarks,
            passingMarks: editing.passingMarks,
          },
    [editing, sessionId],
  );

  const form = useForm<FormInput>({
    resolver: zodResolver(formSchema),
    defaultValues: blank(),
  });

  React.useEffect(() => {
    if (open) form.reset(blank());
  }, [open, form, blank]);

  const classId = form.watch("classId");
  const sectionOptions = useSectionOptions(
    db ?? undefined,
    classId === "" ? undefined : classId,
  );

  const visibleClassOptions =
    scopeLock === undefined
      ? (classOptions ?? [])
      : (classOptions ?? []).filter((option) =>
          scopeLock.classIds.includes(option.value),
        );
  const visibleSectionOptions =
    scopeLock === undefined
      ? (sectionOptions ?? [])
      : (sectionOptions ?? []).filter(
          (option) =>
            scopeLock.sectionIdsByClass.get(classId)?.includes(option.value) ??
            false,
        );
  const visibleSubjectOptions =
    scopeLock === undefined
      ? (subjectOptions ?? [])
      : (subjectOptions ?? []).filter((option) =>
          classId === ""
            ? scopeLock.classIds.some(
                (id) =>
                  scopeLock.subjectIdsByClass.get(id)?.includes(option.value) ??
                  false,
              )
            : (scopeLock.subjectIdsByClass
                .get(classId)
                ?.includes(option.value) ?? false),
        );

  return (
    <FormDialog<FormInput, { warnings: string[] }>
      open={open}
      onOpenChange={onOpenChange}
      title={editing === undefined ? "Add test" : `Edit ${editing.subjectName}`}
      description="One test per subject and class group; leave the section empty for a whole-class test."
      form={form}
      submitLabel={editing === undefined ? "Add test" : "Save"}
      onSubmit={async (values) => {
        const result = await upsertTestAction(values);
        return result.ok ? { ok: true, data: { warnings: result.data.warnings } } : result;
      }}
      onSuccess={(data) => {
        toast.success(editing === undefined ? "Test scheduled" : "Test updated");
        for (const warning of data?.warnings ?? []) {
          toast.warning(warning.replace(/^TST_DATE_CONFLICT:\s*/, ""), {
            description: "Scheduled anyway — same-day papers are allowed.",
          });
        }
        onSaved();
      }}
    >
      <FormRow>
        <FormField
          control={form.control}
          name="classId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Class</FormLabel>
              <FormControl>
                <ComboBox
                  options={visibleClassOptions}
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(value) => {
                    field.onChange(value ?? "");
                    form.setValue("sectionId", null);
                  }}
                  placeholder="Pick a class"
                  searchPlaceholder="Search classes…"
                  disabled={editing !== undefined}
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
                  options={[
                    { value: ALL_SECTIONS, label: "All sections" },
                    ...visibleSectionOptions,
                  ]}
                  value={field.value ?? ALL_SECTIONS}
                  onValueChange={(value) =>
                    field.onChange(value === ALL_SECTIONS || value === undefined ? null : value)
                  }
                  placeholder="All sections"
                  searchPlaceholder="Search sections…"
                  disabled={editing !== undefined}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="subjectId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Subject</FormLabel>
            <FormControl>
              <ComboBox
                options={visibleSubjectOptions}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
                placeholder="Pick a subject"
                searchPlaceholder="Search subjects…"
                disabled={editing !== undefined}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormRow>
        <FormField
          control={form.control}
          name="testDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Date</FormLabel>
              <FormControl>
                <DatePicker
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(value) => field.onChange(value ?? "")}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="durationMinutes"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Duration (min)</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={5}
                  max={600}
                  value={Number.isNaN(field.value) ? "" : field.value}
                  onChange={(event) => field.onChange(event.target.valueAsNumber)}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormRow>
        <FormField
          control={form.control}
          name="totalMarks"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Total marks</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1000}
                  value={Number.isNaN(field.value) ? "" : field.value}
                  onChange={(event) => field.onChange(event.target.valueAsNumber)}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="passingMarks"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Passing marks</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={1000}
                  placeholder="Optional"
                  value={field.value ?? ""}
                  onChange={(event) =>
                    field.onChange(
                      Number.isNaN(event.target.valueAsNumber)
                        ? null
                        : event.target.valueAsNumber,
                    )
                  }
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
    </FormDialog>
  );
}
