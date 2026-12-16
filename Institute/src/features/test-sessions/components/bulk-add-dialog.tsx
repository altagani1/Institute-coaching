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
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import type { OfflineDb } from "@/offline/db";

import { bulkCreateTestsAction } from "../actions";
import { bulkCreateTestsSchema } from "../schemas";
import { useClassOptions, useGroupSubjectIds, useSectionOptions } from "../hooks";

/**
 * "Add all subjects for class 9th-A" (08 §5.2 bulk helper): one test per
 * subject taught in the group (`teacher_assignments`), skipping subjects
 * already scheduled. Test ids are client-minted per subject so replays stay
 * idempotent.
 */

const formSchema = bulkCreateTestsSchema.omit({
  batchId: true,
  testIdsBySubject: true,
});
type FormInput = z.infer<typeof formSchema>;

const ALL_SECTIONS = "__all__";

export function BulkAddTestsDialog({
  db,
  open,
  onOpenChange,
  sessionId,
  onSaved,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  onSaved: () => void;
}) {
  const classOptions = useClassOptions(db ?? undefined);

  const blank = React.useCallback(
    (): FormInput => ({
      testSessionId: sessionId,
      classId: "",
      sectionId: null,
      testDate: "",
      durationMinutes: 60,
      totalMarks: 100,
      passingMarks: null,
    }),
    [sessionId],
  );

  const form = useForm<FormInput>({
    resolver: zodResolver(formSchema),
    defaultValues: blank(),
  });

  React.useEffect(() => {
    if (open) form.reset(blank());
  }, [open, form, blank]);

  const classId = form.watch("classId");
  const sectionId = form.watch("sectionId");
  const sectionOptions = useSectionOptions(
    db ?? undefined,
    classId === "" ? undefined : classId,
  );
  const subjectIds = useGroupSubjectIds(
    db ?? undefined,
    classId === "" ? null : { classId, sectionId: sectionId ?? null },
  );

  return (
    <FormDialog<FormInput, { created: number; skipped: number }>
      open={open}
      onOpenChange={onOpenChange}
      title="Add all subjects"
      description="Creates one test per subject taught in the group (subjects that already have a test are skipped)."
      form={form}
      submitLabel={
        subjectIds === undefined || subjectIds.length === 0
          ? "Add tests"
          : `Add ${subjectIds.length} test(s)`
      }
      onSubmit={async (values) => {
        if (subjectIds === undefined || subjectIds.length === 0) {
          throw new AppError(
            "TST_NO_SUBJECTS",
            "No subjects are assigned to this group — assign teachers first.",
            409,
          );
        }
        const result = await bulkCreateTestsAction({
          ...values,
          testIdsBySubject: Object.fromEntries(
            subjectIds.map((subjectId) => [subjectId, newId()]),
          ),
        });
        if (!result.ok) return result;
        for (const warning of result.data.warnings) {
          toast.warning(warning.replace(/^TST_DATE_CONFLICT:\s*/, ""));
        }
        return {
          ok: true,
          data: {
            created: result.data.createdTestIds.length,
            skipped: result.data.skippedSubjectIds.length,
          },
        };
      }}
      onSuccess={(data) => {
        toast.success(
          `Added ${data?.created ?? 0} test(s)` +
            ((data?.skipped ?? 0) > 0 ? `, ${data?.skipped} already scheduled` : ""),
        );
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
                  options={classOptions ?? []}
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(value) => {
                    field.onChange(value ?? "");
                    form.setValue("sectionId", null);
                  }}
                  placeholder="Pick a class"
                  searchPlaceholder="Search classes…"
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
                    ...(sectionOptions ?? []),
                  ]}
                  value={field.value ?? ALL_SECTIONS}
                  onValueChange={(value) =>
                    field.onChange(
                      value === ALL_SECTIONS || value === undefined ? null : value,
                    )
                  }
                  placeholder="All sections"
                  searchPlaceholder="Search sections…"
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
          name="testDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Date (first paper)</FormLabel>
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
