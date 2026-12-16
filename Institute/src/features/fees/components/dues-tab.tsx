"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import type { ColumnDef } from "@tanstack/react-table";
import { AlarmClockIcon, ReceiptTextIcon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { parseAsBoolean, useQueryState } from "nuqs";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { DataTable, DataTableColumnHeader } from "@/components/data-table";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { EmptyState } from "@/components/states/empty-state";
import { FormDialog, MoneyInput } from "@/components/forms";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { formatPKR, paisaToJSON } from "@/lib/money";
import { cn } from "@/lib/utils";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import { waiveFineAction } from "@/features/fees/actions";
import { useInvoicesIndex, type InvoiceListRow } from "@/features/fees/hooks";
import { waiveFineSchema } from "@/features/fees/schemas";

/**
 * DUES tab (08 §1.9): every invoice on the mirror, filterable by period
 * month / status / class-section, with the DEFAULTERS quick filter (unpaid
 * past due). Overdue rows are tinted; fines are visible as their own column
 * with the admin waive action (compensating discount line — `fees:approve`,
 * online-only). Row → the student's ledger.
 */

const STATUS_OPTIONS = [
  { value: "issued", label: "Issued" },
  { value: "partially_paid", label: "Partially paid" },
  { value: "paid", label: "Paid" },
  { value: "cancelled", label: "Cancelled" },
] as const;

function statusBadge(row: InvoiceListRow) {
  if (row.status === "paid") return <StatusBadge status="paid" />;
  if (row.overdue) return <StatusBadge status="overdue" />;
  if (row.status === "partially_paid") return <StatusBadge status="partial" />;
  if (row.status === "cancelled") {
    return <StatusBadge status="cancelled" label="Cancelled" />;
  }
  return <StatusBadge status="issued" label="Issued" />;
}

export function DuesTab({ db }: { db: OfflineDb }) {
  const router = useRouter();
  const online = useOnlineStatus();
  const canApprove = usePermission("fees:approve");

  const [month, setMonth] = useQueryState("month");
  const [status, setStatus] = useQueryState("status");
  const [classId, setClassId] = useQueryState("class");
  const [sectionId, setSectionId] = useQueryState("section");
  const [overdueOnly, setOverdueOnly] = useQueryState(
    "defaulters",
    parseAsBoolean.withDefault(false),
  );
  const [waiveTarget, setWaiveTarget] = React.useState<InvoiceListRow | null>(null);

  const structure = useStructureOptions(db);
  const rows = useInvoicesIndex(db, {
    ...(month === null || month === "" ? {} : { month }),
    ...(status === null ? {} : { status }),
    ...(classId === null ? {} : { classId }),
    ...(sectionId === null ? {} : { sectionId }),
    overdueOnly,
  });

  const columns = React.useMemo<ColumnDef<InvoiceListRow, never>[]>(
    () => [
      {
        accessorKey: "invoiceNo",
        header: "Invoice #",
        enableSorting: false,
        cell: ({ row }) => (
          <span className="font-mono text-xs">{row.original.invoiceNo}</span>
        ),
      },
      {
        accessorKey: "studentName",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Student" />
        ),
        cell: ({ row }) => (
          <div className="flex flex-col">
            <span className="font-medium">{row.original.studentName}</span>
            <span className="text-xs text-muted-foreground">
              {[row.original.admissionNo, row.original.classLabel]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
        ),
      },
      {
        accessorKey: "periodLabel",
        header: "Period",
        enableSorting: false,
      },
      {
        accessorKey: "dueDate",
        header: ({ column }) => <DataTableColumnHeader column={column} title="Due" />,
        cell: ({ row }) => (
          <span
            className={cn(
              "tabular-nums",
              row.original.overdue && "font-medium text-status-overdue",
            )}
          >
            {row.original.dueDate}
          </span>
        ),
      },
      {
        accessorKey: "netSort",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Amount" />
        ),
        cell: ({ row }) => (
          <span className="tabular-nums">{formatPKR(row.original.netPaisa)}</span>
        ),
      },
      {
        id: "paid",
        header: "Paid",
        enableSorting: false,
        cell: ({ row }) => (
          <span className="tabular-nums">{formatPKR(row.original.paidPaisa)}</span>
        ),
      },
      {
        id: "remainder",
        header: "Balance",
        enableSorting: false,
        cell: ({ row }) => (
          <span
            className={cn(
              "font-medium tabular-nums",
              row.original.overdue && "text-status-overdue",
            )}
          >
            {formatPKR(row.original.remainderPaisa)}
          </span>
        ),
      },
      {
        id: "fine",
        header: "Fine",
        enableSorting: false,
        cell: ({ row }) =>
          row.original.finePaisa > 0n ? (
            <span className="flex items-center gap-1">
              <span className="tabular-nums text-status-overdue">
                {formatPKR(row.original.finePaisa)}
              </span>
              {canApprove ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-xs"
                  disabled={!online}
                  title={online ? "Waive fine (admin)" : "Requires connection"}
                  onClick={(event) => {
                    event.stopPropagation();
                    setWaiveTarget(row.original);
                  }}
                >
                  Waive
                </Button>
              ) : null}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: "status",
        header: "Status",
        enableSorting: false,
        cell: ({ row }) => statusBadge(row.original),
      },
    ],
    [canApprove, online],
  );

  const hasFilters =
    (month ?? "") !== "" || status !== null || classId !== null || sectionId !== null;

  return (
    <>
      <DataTable<InvoiceListRow>
        columns={columns}
        data={rows}
        searchableKeys={["studentName", "admissionNo", "invoiceNo", "classLabel"]}
        searchPlaceholder="Search student, invoice #…  ( / )"
        onRowClick={(row) => router.push(`/fees/students/${row.studentId}`)}
        initialSorting={[{ id: "dueDate", desc: true }]}
        toolbar={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={overdueOnly ? "default" : "outline"}
              size="sm"
              onClick={() => void setOverdueOnly(!overdueOnly)}
            >
              <AlarmClockIcon />
              Defaulters
            </Button>
            <Input
              type="month"
              value={month ?? ""}
              onChange={(event) =>
                void setMonth(event.target.value === "" ? null : event.target.value)
              }
              className="h-8 w-36"
              aria-label="Period month"
            />
            <Select
              value={status ?? ""}
              onValueChange={(value) => void setStatus(value === "" ? null : value)}
            >
              <SelectTrigger size="sm" className="w-36" aria-label="Status">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                {STATUS_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={classId ?? ""}
              onValueChange={(value) => {
                void setClassId(value === "" ? null : value);
                void setSectionId(null);
              }}
            >
              <SelectTrigger size="sm" className="w-32" aria-label="Class">
                <SelectValue placeholder="Class" />
              </SelectTrigger>
              <SelectContent>
                {structure.classes.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={sectionId ?? ""}
              onValueChange={(value) => void setSectionId(value === "" ? null : value)}
            >
              <SelectTrigger size="sm" className="w-32" aria-label="Section">
                <SelectValue placeholder="Section" />
              </SelectTrigger>
              <SelectContent>
                {structure.sections
                  .filter((section) => classId === null || section.classId === classId)
                  .map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            {hasFilters || overdueOnly ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  void setMonth(null);
                  void setStatus(null);
                  void setClassId(null);
                  void setSectionId(null);
                  void setOverdueOnly(false);
                }}
              >
                <XIcon />
                Clear
              </Button>
            ) : null}
          </div>
        }
        emptyState={
          <EmptyState
            icon={ReceiptTextIcon}
            title="No invoices yet"
            description="Monthly dues generate automatically on each institute's billing day."
          />
        }
      />

      <WaiveFineDialog target={waiveTarget} onClose={() => setWaiveTarget(null)} />
    </>
  );
}

/* -------------------------------------------------------------------------- *
 * Class/section options (fees' own tiny mirror join — ADR-1)
 * -------------------------------------------------------------------------- */

function useStructureOptions(db: OfflineDb): {
  classes: { id: string; name: string }[];
  sections: { id: string; name: string; classId: string }[];
} {
  const options = useLiveData(async () => {
    const [classes, sections] = await Promise.all([
      db.classes.toArray(),
      db.sections.toArray(),
    ]);
    return {
      classes: classes
        .filter((row) => row.deleted_at == null)
        .map((row) => ({
          id: row.id,
          name: typeof row["name"] === "string" ? row["name"] : "—",
        })),
      sections: sections
        .filter((row) => row.deleted_at == null)
        .map((row) => ({
          id: row.id,
          name: typeof row["name"] === "string" ? row["name"] : "—",
          classId: typeof row["class_id"] === "string" ? row["class_id"] : "",
        })),
    };
  }, [db.name]);
  return options ?? { classes: [], sections: [] };
}

/* -------------------------------------------------------------------------- *
 * Waive fine (08 §1.9: compensating discount line, `fees:approve`, online)
 * -------------------------------------------------------------------------- */

const waiveFormSchema = waiveFineSchema.omit({ invoiceId: true });
type WaiveFormValues = z.infer<typeof waiveFormSchema>;

function WaiveFineDialog({
  target,
  onClose,
}: {
  target: InvoiceListRow | null;
  onClose: () => void;
}) {
  const sync = useSyncContext();
  const form = useForm<WaiveFormValues>({
    resolver: zodResolver(waiveFormSchema),
    defaultValues: { amountPaisa: "", reason: "" },
  });

  React.useEffect(() => {
    if (target !== null) {
      form.reset({ amountPaisa: paisaToJSON(target.finePaisa), reason: "" });
    }
  }, [target, form]);

  return (
    <FormDialog<WaiveFormValues>
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Waive fine — ${target?.invoiceNo ?? ""}`}
      description="Adds a compensating discount line to the invoice. The fine itself stays on record."
      form={form}
      submitLabel="Waive fine"
      onSubmit={async (values) => {
        if (target === null) return undefined;
        return waiveFineAction({ ...values, invoiceId: target.id });
      }}
      onSuccess={() => {
        toast.success("Fine waived.");
        void sync?.client.syncNow();
        onClose();
      }}
    >
      <FormField
        control={form.control}
        name="amountPaisa"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Amount to waive</FormLabel>
            <FormControl>
              <MoneyInput value={field.value} onValueChange={field.onChange} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="reason"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Reason</FormLabel>
            <FormControl>
              <Textarea rows={2} {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
