"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { PlusIcon, ReceiptTextIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import {
  DataTable,
  DataTableColumnHeader,
  syncChipColumn,
} from "@/components/data-table";
import { InfoGrid } from "@/components/detail-page/info-grid";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { EmptyState } from "@/components/states/empty-state";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/confirm";
import { formatCivil, type CivilDate } from "@/lib/dates";
import { formatPKR, paisaFromJSON } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";

import { approveVoucherAction, voidVoucherAction } from "../actions";
import { useExpenseCategories, useVouchers } from "../hooks";
import {
  PAYMENT_METHOD_LABEL,
  VOUCHER_STATUS_LABEL,
  type PeriodKey,
} from "../schemas";
import type { VoucherListRow } from "../types";
import { RecordVoucherSheet } from "./record-voucher-sheet";

/**
 * Vouchers tab (08 §2.2): offline-first DataTable over the mirror with the
 * record-voucher quick flow. Row click opens a detail sheet; approve/void
 * are online-only admin review gates (02 §7.2) followed by `syncNow()` so
 * the mirror converges immediately.
 */

const COLUMNS: ColumnDef<VoucherListRow, never>[] = [
  syncChipColumn<VoucherListRow>(),
  {
    accessorKey: "expense_date",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Date" />,
    cell: ({ row }) => formatCivil(row.original.expense_date as CivilDate, "medium"),
  },
  {
    accessorKey: "display_no",
    header: "Voucher #",
    enableSorting: false,
    cell: ({ row }) => (
      <span className="font-mono text-xs">{row.original.display_no}</span>
    ),
  },
  {
    accessorKey: "category_name",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Category" />
    ),
  },
  {
    accessorKey: "payee_name",
    header: "Paid to",
    enableSorting: false,
    cell: ({ row }) =>
      row.original.payee_name ?? (
        <span className="text-muted-foreground">—</span>
      ),
  },
  {
    accessorKey: "amount_paisa",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Amount" />
    ),
    sortingFn: (a, b) => {
      const diff =
        paisaFromJSON(a.original.amount_paisa) -
        paisaFromJSON(b.original.amount_paisa);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    },
    cell: ({ row }) => (
      <span className="tabular-nums">
        {formatPKR(paisaFromJSON(row.original.amount_paisa))}
      </span>
    ),
  },
  {
    accessorKey: "status",
    header: "Status",
    enableSorting: false,
    cell: ({ row }) => (
      <StatusBadge
        status={row.original.status}
        label={VOUCHER_STATUS_LABEL[row.original.status]}
      />
    ),
  },
];

export function VouchersTab({
  db,
  period,
}: {
  db: OfflineDb;
  period: PeriodKey;
}) {
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const canCreate = usePermission("expenses:create");
  const canApprove = usePermission("expenses:approve");
  const confirm = useConfirm();

  const [categoryFilter, setCategoryFilter] = React.useState("all");
  const [recordOpen, setRecordOpen] = React.useState(false);
  const [selected, setSelected] = React.useState<VoucherListRow | null>(null);
  const [voidReason, setVoidReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const categories = useExpenseCategories(db);
  const vouchers = useVouchers(db, period);
  const rows = React.useMemo(
    () =>
      vouchers?.filter(
        (row) => categoryFilter === "all" || row.category_id === categoryFilter,
      ),
    [vouchers, categoryFilter],
  );

  const closeDetail = () => {
    setSelected(null);
    setVoidReason("");
  };

  const handleApprove = async (voucher: VoucherListRow) => {
    setBusy(true);
    try {
      const result = await approveVoucherAction({ voucherId: voucher.id });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      if (result.data.possibleDuplicateIds.length > 0) {
        toast.warning(
          "Approved — but a same-day voucher with the same category and " +
            "amount exists. Check for a double entry.",
        );
      } else {
        toast.success("Voucher approved.");
      }
      void sync?.client.syncNow();
      closeDetail();
    } finally {
      setBusy(false);
    }
  };

  const handleVoid = async (voucher: VoucherListRow) => {
    if (voidReason.trim().length < 3) {
      toast.error("Give a short reason for the void.");
      return;
    }
    const confirmed = await confirm({
      title: `Void voucher ${voucher.display_no}?`,
      description:
        "The voucher number stays in the book as a VOID entry. This cannot be undone.",
      confirmLabel: "Void voucher",
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await voidVoucherAction({
        voucherId: voucher.id,
        reason: voidReason.trim(),
      });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      toast.success("Voucher voided.");
      void sync?.client.syncNow();
      closeDetail();
    } finally {
      setBusy(false);
    }
  };

  const recordButton = canCreate ? (
    <Button onClick={() => setRecordOpen(true)}>
      <PlusIcon /> Record expense
    </Button>
  ) : null;

  return (
    <>
      <DataTable<VoucherListRow>
        columns={COLUMNS}
        data={rows}
        searchableKeys={["display_no", "category_name", "payee_name", "description"]}
        searchPlaceholder="Search voucher #, category, payee…  ( / )"
        onRowClick={(row) => setSelected(row)}
        initialSorting={[{ id: "expense_date", desc: true }]}
        toolbar={
          <>
            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger className="w-44" aria-label="Filter by category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All categories</SelectItem>
                {(categories ?? []).map((category) => (
                  <SelectItem key={category.id} value={category.id}>
                    {category.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="ms-auto">{recordButton}</div>
          </>
        }
        emptyState={
          <EmptyState
            icon={ReceiptTextIcon}
            title="No expenses this month"
            description="Record rent, bills and purchases here — entries work offline."
            action={recordButton ?? undefined}
          />
        }
      />

      <RecordVoucherSheet db={db} open={recordOpen} onOpenChange={setRecordOpen} />

      <Sheet
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) closeDetail();
        }}
      >
        <SheetContent side="right" className="w-full sm:max-w-md">
          {selected === null ? null : (
            <>
              <SheetHeader>
                <SheetTitle>Voucher {selected.display_no}</SheetTitle>
                <SheetDescription>
                  {selected.category_name} ·{" "}
                  {formatCivil(selected.expense_date as CivilDate, "long")}
                </SheetDescription>
              </SheetHeader>
              <div className="flex-1 space-y-4 overflow-y-auto px-4">
                <div className="text-2xl font-semibold tabular-nums">
                  {formatPKR(paisaFromJSON(selected.amount_paisa))}
                </div>
                <InfoGrid
                  items={[
                    {
                      label: "Status",
                      value: (
                        <StatusBadge
                          status={selected.status}
                          label={VOUCHER_STATUS_LABEL[selected.status]}
                        />
                      ),
                    },
                    {
                      label: "Method",
                      value: PAYMENT_METHOD_LABEL[selected.method],
                    },
                    { label: "Reference", value: selected.method_ref ?? "—" },
                    { label: "Paid to", value: selected.payee_name ?? "—" },
                    {
                      label: "Provisional #",
                      value: selected.provisional_voucher_no ?? "—",
                    },
                    { label: "Note", value: selected.description ?? "—" },
                    ...(selected.status === "voided"
                      ? [
                          {
                            label: "Void reason",
                            value: selected.void_reason ?? "—",
                          },
                        ]
                      : []),
                  ]}
                />
                {canApprove && selected.status === "recorded" ? (
                  <div className="space-y-2">
                    <Textarea
                      rows={2}
                      placeholder="Void reason (required only to void)"
                      value={voidReason}
                      onChange={(event) => setVoidReason(event.target.value)}
                      disabled={!online || busy}
                    />
                    {!online ? (
                      <p className="text-xs text-muted-foreground">
                        Approving and voiding need a connection.
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {canApprove && selected.status !== "voided" ? (
                <SheetFooter className="flex-row justify-end gap-2 border-t">
                  <Button
                    variant="destructive"
                    disabled={!online || busy}
                    onClick={() => void handleVoid(selected)}
                  >
                    Void
                  </Button>
                  {selected.status === "recorded" ? (
                    <Button
                      disabled={!online || busy}
                      onClick={() => void handleApprove(selected)}
                    >
                      Approve
                    </Button>
                  ) : null}
                </SheetFooter>
              ) : null}
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
