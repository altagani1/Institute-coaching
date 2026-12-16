"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { FormDialog } from "@/components/forms";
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

import {
  enqueueCreateClass,
  enqueueUpdateClass,
} from "../mutations.offline";
import { classFormSchema, type ClassFormInput } from "../schemas";
import type { ClassRow } from "../types";

/**
 * Create/rename a class (grade level) — an OFFLINE-capable master.* intent:
 * submit enqueues to the outbox and the optimistic row renders immediately
 * (05 §5.2). Duplicate names are pre-checked against the local mirror so an
 * honest duplicate never becomes a dead letter.
 */
export function ClassFormDialog({
  db,
  open,
  onOpenChange,
  editing,
  existing,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Present = edit mode. */
  editing?: ClassRow;
  existing: ClassRow[];
}) {
  const form = useForm<ClassFormInput>({
    resolver: zodResolver(classFormSchema),
    defaultValues: { name: "", levelOrder: 1 },
  });

  React.useEffect(() => {
    if (open) {
      form.reset(
        editing === undefined
          ? { name: "", levelOrder: 1 }
          : { name: editing.name, levelOrder: editing.level_order },
      );
    }
  }, [open, editing, form]);

  return (
    <FormDialog<ClassFormInput, void>
      open={open}
      onOpenChange={onOpenChange}
      title={editing === undefined ? "Add class" : `Edit ${editing.name}`}
      description="A class is a grade level (e.g. 9th). Sections live inside it."
      form={form}
      submitLabel={editing === undefined ? "Add class" : "Save"}
      onSubmit={async (values) => {
        if (db === null) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "Offline storage is still starting up — try again in a moment.",
            409,
          );
        }
        const duplicate = existing.some(
          (row) =>
            row.id !== editing?.id &&
            row.name.trim().toLowerCase() === values.name.trim().toLowerCase(),
        );
        if (duplicate) {
          throw new AppError(
            "CLS_DUPLICATE_NAME",
            `A class named "${values.name}" already exists.`,
            409,
          );
        }
        if (editing === undefined) {
          await enqueueCreateClass(db, values);
        } else {
          await enqueueUpdateClass(db, {
            id: editing.id,
            baseVersion: editing.version,
            changes: values,
          });
        }
      }}
      onSuccess={() =>
        toast.success(editing === undefined ? "Class added" : "Class updated", {
          description: "Saved on this device — syncs automatically.",
        })
      }
    >
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Class name</FormLabel>
            <FormControl>
              <Input placeholder="e.g. 9th" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="levelOrder"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Level (sort order)</FormLabel>
            <FormControl>
              <Input
                type="number"
                inputMode="numeric"
                min={0}
                max={1000}
                value={Number.isNaN(field.value) ? "" : field.value}
                onChange={(event) => field.onChange(event.target.valueAsNumber)}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
