"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { LockIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { FormDialog } from "@/components/forms";
import { useConfirm } from "@/components/confirm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";

import {
  createExpenseCategoryAction,
  deleteExpenseCategoryAction,
  renameExpenseCategoryAction,
} from "../actions";
import { useExpenseCategories } from "../hooks";
import { categoryFormSchema, type CategoryFormValues } from "../schemas";
import type { CategoryRow } from "../types";

/**
 * Categories tab (02 §7.1 — category R): the mirror is the read path
 * (offline-capable); CRUD is online-only admin Server Actions. System
 * categories are seeded per institute — rename allowed, delete blocked.
 */
export function CategoriesTab({ db }: { db: OfflineDb }) {
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const canManage = usePermission("expenses:update");
  const canDelete = usePermission("expenses:delete");
  const confirm = useConfirm();

  const categories = useExpenseCategories(db);
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<CategoryRow | null>(null);

  const form = useForm<CategoryFormValues>({
    resolver: zodResolver(categoryFormSchema),
    defaultValues: { name: "" },
  });

  const openCreate = () => {
    setEditing(null);
    form.reset({ name: "" });
    setDialogOpen(true);
  };
  const openRename = (category: CategoryRow) => {
    setEditing(category);
    form.reset({ name: category.name });
    setDialogOpen(true);
  };

  const handleDelete = async (category: CategoryRow) => {
    const confirmed = await confirm({
      title: `Delete '${category.name}'?`,
      description: "Only unused custom categories can be deleted.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteExpenseCategoryAction({ categoryId: category.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Category deleted.");
    void sync?.client.syncNow();
  };

  return (
    <div className="space-y-3">
      {canManage ? (
        <div className="flex justify-end">
          <Button onClick={openCreate} disabled={!online}>
            <PlusIcon /> New category
          </Button>
        </div>
      ) : null}

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Name</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead className="w-28 text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(categories ?? []).map((category) => (
              <TableRow key={category.id}>
                <TableCell className="font-medium">{category.name}</TableCell>
                <TableCell>
                  {category.is_system ? (
                    <Badge variant="secondary">
                      <LockIcon className="size-3" /> System
                    </Badge>
                  ) : (
                    <Badge variant="outline">Custom</Badge>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {canManage ? (
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Rename ${category.name}`}
                        disabled={!online}
                        onClick={() => openRename(category)}
                      >
                        <PencilIcon />
                      </Button>
                      {canDelete && !category.is_system ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Delete ${category.name}`}
                          disabled={!online}
                          onClick={() => void handleDelete(category)}
                        >
                          <Trash2Icon />
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <FormDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title={editing === null ? "New category" : `Rename '${editing.name}'`}
        form={form}
        submitLabel={editing === null ? "Create" : "Rename"}
        onSubmit={async (values) => {
          const result =
            editing === null
              ? await createExpenseCategoryAction(values)
              : await renameExpenseCategoryAction({
                  categoryId: editing.id,
                  name: values.name,
                });
          if (result.ok) {
            toast.success(editing === null ? "Category created." : "Category renamed.");
            void sync?.client.syncNow();
          }
          return result;
        }}
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Marketing" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormDialog>
    </div>
  );
}
