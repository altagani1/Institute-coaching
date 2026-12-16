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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { newId } from "@/lib/ids";
import type { OfflineDb } from "@/offline/db";

import { createTestSessionAction } from "../actions";
import { createTestSessionSchema, TEST_SESSION_TYPES } from "../schemas";
import { useGradingSchemeOptions } from "../hooks";

/**
 * Create-session wizard (08 §5.2): type, name (defaulted from the type),
 * date range, grading scheme (default-flagged one preselected). ONLINE-ONLY
 * Server Action (Category R); on success the caller pulls (`syncNow`).
 */

const formSchema = createTestSessionSchema;
type FormInput = z.infer<typeof formSchema>;

const TYPE_LABEL: Record<string, string> = {
  monthly: "Monthly test",
  mid_term: "Mid-term",
  final: "Final exam",
  custom: "Custom",
};

function defaultName(sessionType: string): string {
  const month = new Intl.DateTimeFormat("en-PK", { month: "long" }).format(
    new Date(),
  );
  switch (sessionType) {
    case "monthly":
      return `${month} Monthly Test`;
    case "mid_term":
      return "Mid-Term Examination";
    case "final":
      return "Final Examination";
    default:
      return "";
  }
}

export function SessionFormDialog({
  db,
  open,
  onOpenChange,
  teacherRole,
  onCreated,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Teachers may only open CUSTOM sessions (08 §5.1). */
  teacherRole: boolean;
  onCreated: (sessionId: string) => void;
}) {
  const schemes = useGradingSchemeOptions(db ?? undefined);

  const blank = React.useCallback(
    (): FormInput => ({
      sessionId: newId(),
      name: teacherRole ? "" : defaultName("monthly"),
      sessionType: teacherRole ? "custom" : "monthly",
      startDate: "",
      endDate: "",
    }),
    [teacherRole],
  );

  const form = useForm<FormInput>({
    resolver: zodResolver(formSchema),
    defaultValues: blank(),
  });

  React.useEffect(() => {
    if (open) form.reset(blank());
  }, [open, form, blank]);

  return (
    <FormDialog<FormInput, { sessionId: string }>
      open={open}
      onOpenChange={onOpenChange}
      title="New test session"
      description="A session groups the tests of one exam window and binds the grading scheme."
      form={form}
      submitLabel="Create session"
      onSubmit={async (values) => {
        const result = await createTestSessionAction(values);
        return result.ok ? { ok: true, data: result.data } : result;
      }}
      onSuccess={(data) => {
        toast.success("Test session created");
        if (data !== undefined) onCreated(data.sessionId);
      }}
    >
      <FormField
        control={form.control}
        name="sessionType"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Type</FormLabel>
            <Select
              value={field.value}
              onValueChange={(value) => {
                const previousDefault = defaultName(form.getValues("sessionType"));
                field.onChange(value);
                const current = form.getValues("name");
                if (current === "" || current === previousDefault) {
                  form.setValue("name", defaultName(value));
                }
              }}
              disabled={teacherRole}
            >
              <FormControl>
                <SelectTrigger>
                  <SelectValue placeholder="Pick a type" />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                {TEST_SESSION_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {TYPE_LABEL[type]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Name</FormLabel>
            <FormControl>
              <Input placeholder="e.g. August Monthly Test" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormRow>
        <FormField
          control={form.control}
          name="startDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Starts</FormLabel>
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
          name="endDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Ends</FormLabel>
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
      </FormRow>
      <FormField
        control={form.control}
        name="gradingSchemeId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Grading scheme</FormLabel>
            <FormControl>
              <ComboBox
                options={schemes ?? []}
                value={field.value}
                onValueChange={(value) => field.onChange(value)}
                placeholder="Default scheme"
                searchPlaceholder="Search schemes…"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
