"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { LayersIcon, PlusIcon, Trash2Icon } from "lucide-react";
import * as React from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { toast } from "sonner";

import {
  ComboBox,
  DatePicker,
  FormSheet,
  MoneyInput,
} from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { todayInZone } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import {
  createFeeStructureAction,
  updateFeeStructureAction,
} from "@/features/fees/actions";
import {
  useFeesSettings,
  useFeeStructures,
  useOfflineDb,
  type StructureListRow,
} from "@/features/fees/hooks";
import {
  createFeeStructureSchema,
  FEE_ITEM_TYPE_LABEL,
  FEE_ITEM_TYPES,
  FEE_RECURRENCES,
  type CreateFeeStructureInput,
} from "@/features/fees/schemas";

/**
 * /fees/structures (08 §1.2–§1.3, admin): effective-dated price lists,
 * listed from the mirror (offline read), edited ONLINE-ONLY. Repricing is a
 * NEW effective-dated row superseding the old one — amounts on an existing
 * structure are never updated (an LWW overwrite would silently reprice
 * issued invoices).
 */
export function StructuresScreen() {
  const db = useOfflineDb();
  const online = useOnlineStatus();
  const canEdit = usePermission("fees:update");
  const structures = useFeeStructures(db);

  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [reprice, setReprice] = React.useState<StructureListRow | null>(null);

  if (db === null || structures === undefined) {
    return (
      <>
        <PageHeader title="Fee structures" />
        <PageSkeleton table tableRows={6} />
      </>
    );
  }

  const newButton = canEdit ? (
    <Button
      disabled={!online}
      title={online ? undefined : "Requires connection"}
      onClick={() => {
        setReprice(null);
        setSheetOpen(true);
      }}
    >
      <PlusIcon />
      New structure
    </Button>
  ) : null;

  return (
    <>
      <PageHeader
        title="Fee structures"
        description="Effective-dated price lists by class and batch. Repricing creates a new version — issued invoices never change."
        actions={newButton}
      />
      {structures.length === 0 ? (
        <EmptyState
          icon={LayersIcon}
          title="No fee structures yet"
          description="Create the institute-wide default first; class or batch structures override it."
          action={newButton ?? undefined}
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {structures.map((structure) => (
            <Card key={structure.id} className="gap-3 py-4">
              <CardHeader className="px-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-sm font-semibold">
                    {structure.name}
                  </CardTitle>
                  <div className="flex items-center gap-2">
                    {structure.superseded ? (
                      <Badge variant="secondary">Superseded</Badge>
                    ) : (
                      <Badge variant="secondary" className="bg-status-paid/15 text-status-paid">
                        Current
                      </Badge>
                    )}
                    {canEdit && !structure.superseded ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!online}
                        title={online ? undefined : "Requires connection"}
                        onClick={() => {
                          setReprice(structure);
                          setSheetOpen(true);
                        }}
                      >
                        New version
                      </Button>
                    ) : null}
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  {structure.scopeLabel} · effective {structure.effectiveFrom}
                </p>
              </CardHeader>
              <CardContent className="px-4">
                <ul className="divide-y text-sm">
                  {structure.items.map((item) => (
                    <li key={item.id} className="flex items-center justify-between py-1.5">
                      <span>
                        {item.label}{" "}
                        <span className="text-xs text-muted-foreground">
                          ({item.recurrence === "monthly" ? "monthly" : item.recurrence === "annual" ? "annual" : "one-time"})
                        </span>
                      </span>
                      <span className="tabular-nums">{formatPKR(item.amountPaisa)}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-right text-sm font-medium tabular-nums">
                  Monthly total: {formatPKR(structure.monthlyTotalPaisa)}
                </p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <StructureSheet
        db={db}
        open={sheetOpen}
        onOpenChange={(open) => {
          setSheetOpen(open);
          if (!open) setReprice(null);
        }}
        reprice={reprice}
      />
    </>
  );
}

/* -------------------------------------------------------------------------- *
 * Structure editor sheet (create + reprice — 03 §10.2 SAs)
 * -------------------------------------------------------------------------- */

const EMPTY_ITEM: CreateFeeStructureInput["items"][number] = {
  itemType: "monthly",
  label: "Tuition fee",
  amountPaisa: "",
  recurrence: "monthly",
};

function StructureSheet({
  db,
  open,
  onOpenChange,
  reprice,
}: {
  db: OfflineDb;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reprice: StructureListRow | null;
}) {
  const sync = useSyncContext();
  const { timezone } = useFeesSettings(db);
  const options = useScopeOptions(db);

  const defaults = React.useMemo<CreateFeeStructureInput>(
    () =>
      reprice === null
        ? {
            name: "",
            classId: null,
            batchId: null,
            effectiveFrom: todayInZone(timezone),
            items: [{ ...EMPTY_ITEM }],
          }
        : {
            name: reprice.name,
            classId: reprice.classId,
            batchId: reprice.batchId,
            effectiveFrom: todayInZone(timezone),
            items: reprice.items.map((item) => ({
              itemType: item.itemType as CreateFeeStructureInput["items"][number]["itemType"],
              label: item.label,
              amountPaisa: item.amountPaisa.toString(),
              recurrence:
                item.recurrence as CreateFeeStructureInput["items"][number]["recurrence"],
            })),
          },
    [reprice, timezone],
  );

  const form = useForm<CreateFeeStructureInput>({
    resolver: zodResolver(createFeeStructureSchema),
    defaultValues: defaults,
  });
  const items = useFieldArray({ control: form.control, name: "items" });

  React.useEffect(() => {
    if (open) form.reset(defaults);
  }, [open, defaults, form]);

  return (
    <FormSheet<CreateFeeStructureInput>
      open={open}
      onOpenChange={onOpenChange}
      title={reprice === null ? "New fee structure" : `Reprice — ${reprice.name}`}
      description={
        reprice === null
          ? "Leave class empty for the institute-wide default."
          : "Creates a new effective-dated version; the current one is superseded from that date."
      }
      form={form}
      submitLabel={reprice === null ? "Create structure" : "Create new version"}
      onSubmit={(values) =>
        reprice === null
          ? createFeeStructureAction(values)
          : updateFeeStructureAction({
              structureId: reprice.id,
              name: values.name,
              effectiveFrom: values.effectiveFrom,
              items: values.items,
            })
      }
      onSuccess={() => {
        toast.success(reprice === null ? "Structure created." : "New version created.");
        void sync?.client.syncNow();
      }}
    >
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Name</FormLabel>
            <FormControl>
              <Input placeholder="e.g. Class 6 · 2026-27" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      {reprice === null ? (
        <>
          <FormField
            control={form.control}
            name="classId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Class (empty = whole institute)</FormLabel>
                <FormControl>
                  <ComboBox
                    options={options.classes}
                    value={field.value ?? undefined}
                    onValueChange={(value) => field.onChange(value ?? null)}
                    placeholder="Institute-wide default"
                    clearable
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="batchId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Batch (optional)</FormLabel>
                <FormControl>
                  <ComboBox
                    options={options.batches}
                    value={field.value ?? undefined}
                    onValueChange={(value) => field.onChange(value ?? null)}
                    placeholder="All batches"
                    clearable
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </>
      ) : null}

      <FormField
        control={form.control}
        name="effectiveFrom"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Effective from</FormLabel>
            <FormControl>
              <DatePicker
                value={field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <div className="space-y-3">
        <p className="text-sm font-medium">Fee items</p>
        {items.fields.map((item, index) => (
          <div key={item.id} className="space-y-2 rounded-md border p-3">
            <div className="flex items-center gap-2">
              <FormField
                control={form.control}
                name={`items.${index}.label`}
                render={({ field }) => (
                  <FormItem className="flex-1">
                    <FormControl>
                      <Input placeholder="Label" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Remove item"
                disabled={items.fields.length === 1}
                onClick={() => items.remove(index)}
              >
                <Trash2Icon />
              </Button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <FormField
                control={form.control}
                name={`items.${index}.itemType`}
                render={({ field }) => (
                  <FormItem>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl>
                        <SelectTrigger className="w-full" aria-label="Item type">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {FEE_ITEM_TYPES.map((type) => (
                          <SelectItem key={type} value={type}>
                            {FEE_ITEM_TYPE_LABEL[type]}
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
                name={`items.${index}.recurrence`}
                render={({ field }) => (
                  <FormItem>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl>
                        <SelectTrigger className="w-full" aria-label="Recurrence">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {FEE_RECURRENCES.map((recurrence) => (
                          <SelectItem key={recurrence} value={recurrence}>
                            {recurrence === "monthly"
                              ? "Monthly"
                              : recurrence === "annual"
                                ? "Annual"
                                : "One-time"}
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
                name={`items.${index}.amountPaisa`}
                render={({ field }) => (
                  <FormItem>
                    <FormControl>
                      <MoneyInput value={field.value} onValueChange={field.onChange} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => items.append({ ...EMPTY_ITEM, label: "" })}
        >
          <PlusIcon />
          Add item
        </Button>
      </div>
    </FormSheet>
  );
}

function useScopeOptions(db: OfflineDb): {
  classes: { value: string; label: string }[];
  batches: { value: string; label: string }[];
} {
  const options = useLiveData(async () => {
    const [classes, batches] = await Promise.all([
      db.classes.toArray(),
      db.batches.toArray(),
    ]);
    const toOption = (row: { id: string; [key: string]: unknown }) => ({
      value: row.id,
      label: typeof row["name"] === "string" ? row["name"] : "—",
    });
    return {
      classes: classes.filter((row) => row.deleted_at == null).map(toOption),
      batches: batches.filter((row) => row.deleted_at == null).map(toOption),
    };
  }, [db.name]);
  return options ?? { classes: [], batches: [] };
}
