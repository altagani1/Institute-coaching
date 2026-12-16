"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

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

import { enqueueCreateBatch, enqueueRenameBatch } from "../mutations.offline";
import { renameSchema } from "../schemas";
import type { BatchRow } from "../types";

type BatchNameInput = z.infer<typeof renameSchema>;

/**
 * Add a second cohort to a session (morning/evening — 07 §1.1) or rename an
 * existing batch. Offline-capable master.* intents; batch names are unique
 * per institute, pre-checked against the mirror.
 */
export function BatchFormDialog({
  db,
  open,
  onOpenChange,
  sessionId,
  sessionName,
  editing,
  allBatches,
}: {
  db: OfflineDb | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  sessionName: string;
  /** Present = rename mode. */
  editing?: BatchRow;
  allBatches: BatchRow[];
}) {
  const form = useForm<BatchNameInput>({
    resolver: zodResolver(renameSchema),
    defaultValues: { name: "" },
  });

  React.useEffect(() => {
    if (open) form.reset({ name: editing?.name ?? "" });
  }, [open, editing, form]);

  return (
    <FormDialog<BatchNameInput, void>
      open={open}
      onOpenChange={onOpenChange}
      title={
        editing === undefined
          ? `Add batch to ${sessionName}`
          : `Rename ${editing.name}`
      }
      description={
        editing === undefined
          ? "A second cohort under the same session (e.g. Morning / Evening)."
          : undefined
      }
      form={form}
      submitLabel={editing === undefined ? "Add batch" : "Save"}
      onSubmit={async (values) => {
        if (db === null) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "Offline storage is still starting up — try again in a moment.",
            409,
          );
        }
        const duplicate = allBatches.some(
          (row) =>
            row.id !== editing?.id &&
            row.deleted_at == null &&
            row.name.trim().toLowerCase() === values.name.trim().toLowerCase(),
        );
        if (duplicate) {
          throw new AppError(
            "CLS_DUPLICATE_NAME",
            `A batch named "${values.name}" already exists.`,
            409,
          );
        }
        if (editing === undefined) {
          await enqueueCreateBatch(db, {
            academicSessionId: sessionId,
            name: values.name,
          });
        } else {
          await enqueueRenameBatch(db, {
            id: editing.id,
            baseVersion: editing.version,
            changes: { name: values.name },
          });
        }
      }}
      onSuccess={() =>
        toast.success(editing === undefined ? "Batch added" : "Batch renamed", {
          description: "Saved on this device — syncs automatically.",
        })
      }
    >
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Batch name</FormLabel>
            <FormControl>
              <Input placeholder="e.g. 2026-27 Evening" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
