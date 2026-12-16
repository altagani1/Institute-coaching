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

import { enqueueUpdateSession } from "../mutations.offline";
import { sessionBatchFormSchema, type SessionBatchFormInput } from "../schemas";
import type { SessionRow } from "../types";

/** Edit a session's name/dates — offline-capable `master.update`. */
export function SessionEditDialog({
  db,
  open,
  onOpenChange,
  session,
  sessions,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  session: SessionRow | undefined;
  sessions: SessionRow[];
}) {
  const form = useForm<SessionBatchFormInput>({
    resolver: zodResolver(sessionBatchFormSchema),
    defaultValues: { name: "", startDate: "", endDate: "" },
  });

  React.useEffect(() => {
    if (open && session !== undefined) {
      form.reset({
        name: session.name,
        startDate: session.start_date,
        endDate: session.end_date,
      });
    }
  }, [open, session, form]);

  return (
    <FormDialog<SessionBatchFormInput, void>
      open={open}
      onOpenChange={onOpenChange}
      title={session === undefined ? "Edit session" : `Edit ${session.name}`}
      form={form}
      onSubmit={async (values) => {
        if (db === null || session === undefined) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "Offline storage is still starting up — try again in a moment.",
            409,
          );
        }
        const duplicate = sessions.some(
          (row) =>
            row.id !== session.id &&
            row.deleted_at == null &&
            row.name.trim().toLowerCase() === values.name.trim().toLowerCase(),
        );
        if (duplicate) {
          throw new AppError(
            "CLS_DUPLICATE_NAME",
            `A session named "${values.name}" already exists.`,
            409,
          );
        }
        await enqueueUpdateSession(db, {
          id: session.id,
          baseVersion: session.version,
          changes: values,
        });
      }}
      onSuccess={() =>
        toast.success("Session updated", {
          description: "Saved on this device — syncs automatically.",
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
              <Input {...field} />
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
