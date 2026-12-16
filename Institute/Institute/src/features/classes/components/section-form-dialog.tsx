"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { FormDialog, FormRow } from "@/components/forms";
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
  enqueueCreateSection,
  enqueueUpdateSection,
} from "../mutations.offline";
import { sectionFormSchema, type SectionFormInput } from "../schemas";
import type { SectionRow } from "../types";

/**
 * Add/edit a section within a class (name + seat capacity) — offline-capable
 * master.* intent. Capacity is advisory (07 §1.7): lowering it below the
 * current enrolled count is allowed and simply surfaces the overflow warning.
 */
export function SectionFormDialog({
  db,
  open,
  onOpenChange,
  classId,
  className,
  editing,
  siblings,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  classId: string;
  className: string;
  /** Present = edit mode. */
  editing?: SectionRow;
  /** Live sections of the same class (duplicate-name pre-check). */
  siblings: SectionRow[];
}) {
  const form = useForm<SectionFormInput>({
    resolver: zodResolver(sectionFormSchema),
    defaultValues: { classId, name: "", capacity: 40 },
  });

  React.useEffect(() => {
    if (open) {
      form.reset(
        editing === undefined
          ? { classId, name: "", capacity: 40 }
          : { classId, name: editing.name, capacity: editing.capacity },
      );
    }
  }, [open, editing, classId, form]);

  return (
    <FormDialog<SectionFormInput, void>
      open={open}
      onOpenChange={onOpenChange}
      title={
        editing === undefined
          ? `Add section to ${className}`
          : `Edit ${className} ${editing.name}`
      }
      form={form}
      submitLabel={editing === undefined ? "Add section" : "Save"}
      onSubmit={async (values) => {
        if (db === null) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "Offline storage is still starting up — try again in a moment.",
            409,
          );
        }
        const duplicate = siblings.some(
          (row) =>
            row.id !== editing?.id &&
            row.name.trim().toLowerCase() === values.name.trim().toLowerCase(),
        );
        if (duplicate) {
          throw new AppError(
            "CLS_DUPLICATE_NAME",
            `${className} already has a section "${values.name}".`,
            409,
          );
        }
        if (editing === undefined) {
          await enqueueCreateSection(db, values);
        } else {
          await enqueueUpdateSection(db, {
            id: editing.id,
            baseVersion: editing.version,
            changes: { name: values.name, capacity: values.capacity },
          });
        }
      }}
      onSuccess={() =>
        toast.success(
          editing === undefined ? "Section added" : "Section updated",
          { description: "Saved on this device — syncs automatically." },
        )
      }
    >
      <FormRow>
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Section name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. A" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="capacity"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Capacity (seats)</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1000}
                  value={Number.isNaN(field.value) ? "" : field.value}
                  onChange={(event) =>
                    field.onChange(event.target.valueAsNumber)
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
