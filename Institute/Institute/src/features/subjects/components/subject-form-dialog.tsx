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
  enqueueCreateSubject,
  enqueueUpdateSubject,
} from "../mutations.offline";
import { subjectFormSchema, type SubjectFormInput } from "../schemas";
import type { SubjectRow } from "../types";

/**
 * Create/edit a subject — offline-capable master.* intent. Codes are
 * uppercase-normalized at the Zod boundary (07 §2.7) and pre-checked against
 * the mirror so honest duplicates never dead-letter.
 */
export function SubjectFormDialog({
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
  editing?: SubjectRow;
  existing: SubjectRow[];
}) {
  const form = useForm<SubjectFormInput>({
    resolver: zodResolver(subjectFormSchema),
    defaultValues: { name: "", code: "" },
  });

  React.useEffect(() => {
    if (open) {
      form.reset(
        editing === undefined
          ? { name: "", code: "" }
          : { name: editing.name, code: editing.code },
      );
    }
  }, [open, editing, form]);

  return (
    <FormDialog<SubjectFormInput, void>
      open={open}
      onOpenChange={onOpenChange}
      title={editing === undefined ? "Add subject" : `Edit ${editing.name}`}
      description="Subjects are institute-wide; per-class teaching is set on the Assignments tab."
      form={form}
      submitLabel={editing === undefined ? "Add subject" : "Save"}
      onSubmit={async (values) => {
        if (db === null) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "Offline storage is still starting up — try again in a moment.",
            409,
          );
        }
        const code = values.code.trim().toUpperCase();
        const duplicate = existing.some(
          (row) => row.id !== editing?.id && row.code.toUpperCase() === code,
        );
        if (duplicate) {
          throw new AppError(
            "SUB_DUPLICATE_CODE",
            `A subject with code "${code}" already exists.`,
            409,
          );
        }
        if (editing === undefined) {
          await enqueueCreateSubject(db, values);
        } else {
          await enqueueUpdateSubject(db, {
            id: editing.id,
            baseVersion: editing.version,
            changes: values,
          });
        }
      }}
      onSuccess={() =>
        toast.success(
          editing === undefined ? "Subject added" : "Subject updated",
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
              <FormLabel>Subject name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Physics" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="code"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Code (unique)</FormLabel>
              <FormControl>
                <Input
                  placeholder="e.g. PHY"
                  className="uppercase"
                  {...field}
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
