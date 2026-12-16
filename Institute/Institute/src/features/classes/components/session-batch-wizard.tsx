"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { DatePicker, FormDialog, FormRow } from "@/components/forms";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { AppError } from "@/lib/errors";
import type { OfflineDb } from "@/offline/db";

import { enqueueCreateSessionWithBatch } from "../mutations.offline";
import { sessionBatchFormSchema, type SessionBatchFormInput } from "../schemas";
import type { BatchRow, SessionRow } from "../types";

/**
 * Create-batch wizard (07 §1.1): one name + dates creates the academic
 * session AND its default batch (named after the session) — both queued
 * offline-capable master creates. Making the new session *current* is a
 * separate, deliberate Server Action on the sessions screen.
 */
export function SessionBatchWizard({
  db,
  open,
  onOpenChange,
  sessions,
  batches,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessions: SessionRow[];
  batches: BatchRow[];
}) {
  const form = useForm<SessionBatchFormInput>({
    resolver: zodResolver(sessionBatchFormSchema),
    defaultValues: { name: "", startDate: "", endDate: "" },
  });

  React.useEffect(() => {
    if (open) form.reset({ name: "", startDate: "", endDate: "" });
  }, [open, form]);

  return (
    <FormDialog<SessionBatchFormInput, void>
      open={open}
      onOpenChange={onOpenChange}
      title="New session & batch"
      description="Creates the academic session (calendar) and its batch (the cohort students enroll into) in one go."
      form={form}
      submitLabel="Create"
      onSubmit={async (values) => {
        if (db === null) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "Offline storage is still starting up — try again in a moment.",
            409,
          );
        }
        const clash = (row: { name: string; deleted_at?: string | null }) =>
          row.deleted_at == null &&
          row.name.trim().toLowerCase() === values.name.trim().toLowerCase();
        if (sessions.some(clash) || batches.some(clash)) {
          throw new AppError(
            "CLS_DUPLICATE_NAME",
            `A session or batch named "${values.name}" already exists.`,
            409,
          );
        }
        await enqueueCreateSessionWithBatch(db, values);
      }}
      onSuccess={() =>
        toast.success("Session and batch created", {
          description:
            "Saved on this device — syncs automatically. Use “Make current” when you are ready to switch over.",
        })
      }
    >
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Name</FormLabel>
            <FormControl>
              <Input placeholder="e.g. 2027-28" {...field} />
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
    </FormDialog>
  );
}
