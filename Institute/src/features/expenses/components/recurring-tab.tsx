"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarSyncIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { ComboBox, FormRow, FormSheet, MoneyInput } from "@/components/forms";
import { useConfirm } from "@/components/confirm";
import { EmptyState } from "@/components/states/empty-state";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPKR, paisaFromJSON } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";

import {
  deleteRecurringExpenseAction,
  listRecurringExpensesAction,
  upsertRecurringExpenseAction,
} from "../actions";
import { useExpenseCategories } from "../hooks";
import {
  formatPeriod,
  RECURRENCE_FREQUENCIES,
  RECURRENCE_FREQUENCY_LABEL,
  recurringTemplateFormSchema,
  type RecurringTemplateFormValues,
} from "../schemas";
import type { RecurringTemplateClientRow } from "../types";

/**
 * Recurring tab (02 §7.3 — category O: templates are ONLINE-ONLY, never
 * mirrored; React Query over the list Server Action is the sanctioned
 * online-enrichment read, 05 §5.1). The `materialize-recurring-expenses`
 * job turns due templates into pre-filled `recorded` vouchers at local
 * 06:00 — the admin approval review is where variable figures are fixed up.
 */
export function RecurringTab({ db }: { db: OfflineDb }) {
  const online = useOnlineStatus();
  const canManage = usePermission("expenses:update");
  const canDelete = usePermission("expenses:delete");
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const categories = useExpenseCategories(db);
  const templatesQuery = useQuery({
    queryKey: ["expenses", "recurring-templates"],
    queryFn: async () => {
      const result = await listRecurringExpensesAction();
      if (!result.ok) {
        throw Object.assign(new Error(result.error.error.message), {
          code: result.error.error.code,
        });
      }
      return result.data;
    },
    enabled: online,
  });

  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<RecurringTemplateClientRow | null>(null);

  const form = useForm<RecurringTemplateFormValues>({
    resolver: zodResolver(recurringTemplateFormSchema),
    defaultValues: {
      label: "",
      categoryId: "",
      amountPaisa: "",
      frequency: "monthly",
      dayOfMonth: 1,
      isActive: true,
    },
  });

  const openCreate = () => {
    setEditing(null);
    form.reset({
      label: "",
      categoryId: "",
      amountPaisa: "",
      frequency: "monthly",
      dayOfMonth: 1,
      isActive: true,
    });
    setSheetOpen(true);
  };
  const openEdit = (template: RecurringTemplateClientRow) => {
    setEditing(template);
    form.reset({
      label: template.label,
      categoryId: template.categoryId,
      amountPaisa: template.amountPaisa,
      frequency: template.frequency,
      dayOfMonth: template.dayOfMonth,
      isActive: template.isActive,
    });
    setSheetOpen(true);
  };

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["expenses", "recurring-templates"] });

  const handleDelete = async (template: RecurringTemplateClientRow) => {
    const confirmed = await confirm({
      title: `Delete '${template.label}'?`,
      description: "Already-generated vouchers stay in the books.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteRecurringExpenseAction({ templateId: template.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Recurring expense deleted.");
    void refresh();
  };

  if (!online) {
    return (
      <EmptyState
        icon={CalendarSyncIcon}
        title="Recurring expenses need a connection"
        description="Templates are managed online; generated vouchers still appear in the Vouchers tab offline."
      />
    );
  }

  return (
    <div className="space-y-3">
      {canManage ? (
        <div className="flex justify-end">
          <Button onClick={openCreate}>
            <PlusIcon /> New recurring expense
          </Button>
        </div>
      ) : null}

      {templatesQuery.isPending ? (
        <div className="space-y-2">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-10 w-full" />
          ))}
        </div>
      ) : templatesQuery.isError ? (
        <EmptyState
          icon={CalendarSyncIcon}
          title="Could not load recurring expenses"
          description="Check your connection and try again."
          action={
            <Button variant="outline" onClick={() => void templatesQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : templatesQuery.data.length === 0 ? (
        <EmptyState
          icon={CalendarSyncIcon}
          title="No recurring expenses"
          description="Rent, internet, utilities — templates pre-fill a voucher every cycle at 6 AM."
          action={
            canManage ? (
              <Button onClick={openCreate}>
                <PlusIcon /> New recurring expense
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Label</TableHead>
                <TableHead>Category</TableHead>
                <TableHead>Amount</TableHead>
                <TableHead>Cycle</TableHead>
                <TableHead>Last generated</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-28 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {templatesQuery.data.map((template) => (
                <TableRow key={template.id}>
                  <TableCell className="font-medium">{template.label}</TableCell>
                  <TableCell>{template.categoryName}</TableCell>
                  <TableCell className="tabular-nums">
                    {formatPKR(paisaFromJSON(template.amountPaisa))}
                  </TableCell>
                  <TableCell>
                    {RECURRENCE_FREQUENCY_LABEL[template.frequency]} · day{" "}
                    {template.dayOfMonth}
                  </TableCell>
                  <TableCell>
                    {template.lastGeneratedPeriod === null
                      ? "—"
                      : formatPeriod(template.lastGeneratedPeriod)}
                  </TableCell>
                  <TableCell>
                    {template.isActive ? (
                      <Badge variant="secondary">Active</Badge>
                    ) : (
                      <Badge variant="outline">Paused</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {canManage ? (
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Edit ${template.label}`}
                          onClick={() => openEdit(template)}
                        >
                          <PencilIcon />
                        </Button>
                        {canDelete ? (
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Delete ${template.label}`}
                            onClick={() => void handleDelete(template)}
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
      )}

      <FormSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        title={editing === null ? "New recurring expense" : `Edit '${editing.label}'`}
        description="A pre-filled voucher is generated each cycle and waits for approval."
        form={form}
        submitLabel="Save"
        onSubmit={async (values) => {
          const result = await upsertRecurringExpenseAction({
            ...values,
            ...(editing === null ? {} : { templateId: editing.id }),
          });
          if (result.ok) {
            toast.success("Recurring expense saved.");
            void refresh();
          }
          return result;
        }}
      >
        <FormField
          control={form.control}
          name="label"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Label</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Office rent" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="categoryId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Category</FormLabel>
              <FormControl>
                <ComboBox
                  options={(categories ?? []).map((category) => ({
                    value: category.id,
                    label: category.name,
                  }))}
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(value) => field.onChange(value ?? "")}
                  placeholder="Pick a category"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormRow>
          <FormField
            control={form.control}
            name="amountPaisa"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Amount</FormLabel>
                <FormControl>
                  <MoneyInput value={field.value} onValueChange={field.onChange} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="dayOfMonth"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Day of month</FormLabel>
                <FormControl>
                  <Input
                    type="number"
                    min={1}
                    max={28}
                    value={field.value}
                    onChange={(event) => field.onChange(Number(event.target.value))}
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
            name="frequency"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Frequency</FormLabel>
                <Select value={field.value} onValueChange={field.onChange}>
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {RECURRENCE_FREQUENCIES.map((frequency) => (
                      <SelectItem key={frequency} value={frequency}>
                        {RECURRENCE_FREQUENCY_LABEL[frequency]}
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
            name="isActive"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Active</FormLabel>
                <FormControl>
                  <div className="flex h-9 items-center">
                    <Switch checked={field.value} onCheckedChange={field.onChange} />
                  </div>
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
      </FormSheet>
    </div>
  );
}
