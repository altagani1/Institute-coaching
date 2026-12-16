"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { ShieldCheckIcon } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { DataTable, DataTableColumnHeader } from "@/components/data-table";
import { InfoGrid } from "@/components/detail-page/info-grid";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { EmptyState } from "@/components/states/empty-state";
import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useConfirm } from "@/components/confirm";
import { formatPKR } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import { useSyncContext } from "@/offline/use-sync";

import { resolveHeldPaymentAction } from "@/features/fees/actions";
import type { PaymentView } from "@/features/fees/dues-core";
import {
  useFeesSettings,
  useHeldPayments,
  useOfflineDb,
  type HeldPaymentRow,
} from "@/features/fees/hooks";
import {
  PAYMENT_METHOD_LABELS,
  type PaymentMethod,
} from "@/features/fees/schemas/payments";
import { formatReceiptInstant } from "@/features/fees/schemas/receipt";

/**
 * /fees/held — the admin resolution surface for suspected cross-device
 * duplicates (sync §6 G1, 08 §1.10). Both payments are FACTS: the held row
 * was never numbered and never allocated. **Confirm** allocates the next
 * gapless receipt number NOW and applies the normal allocation engine;
 * **Reject** voids it compensatingly — never numbered, no sequence gap, and
 * the money row is never deleted (ADR-6). Held payments older than 7 days
 * block the monthly close, so this queue must reach zero.
 */
export function HeldPaymentsScreen() {
  const db = useOfflineDb();
  const online = useOnlineStatus();
  const canApprove = usePermission("fees:approve");
  const sync = useSyncContext();
  const confirm = useConfirm();
  const { timezone } = useFeesSettings(db);

  const rows = useHeldPayments(db);
  const [selected, setSelected] = React.useState<HeldPaymentRow | null>(null);
  const [busy, setBusy] = React.useState(false);

  const columns = React.useMemo<ColumnDef<HeldPaymentRow, never>[]>(
    () => [
      {
        id: "collectedAt",
        accessorFn: (row) => row.payment.collectedAt,
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Collected" />
        ),
        cell: ({ row }) => (
          <span className="text-xs">
            {formatReceiptInstant(row.original.payment.collectedAt, timezone)}
          </span>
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
              {row.original.admissionNo}
            </span>
          </div>
        ),
      },
      {
        id: "amount",
        header: "Amount",
        enableSorting: false,
        cell: ({ row }) => (
          <span className="font-medium tabular-nums">
            {formatPKR(row.original.payment.amountPaisa)}
          </span>
        ),
      },
      {
        id: "method",
        header: "Method",
        enableSorting: false,
        cell: ({ row }) =>
          PAYMENT_METHOD_LABELS[row.original.payment.method as PaymentMethod] ??
          row.original.payment.method,
      },
      {
        id: "slip",
        header: "Slip #",
        enableSorting: false,
        cell: ({ row }) => (
          <span className="font-mono text-xs">
            {row.original.payment.provisionalNo ?? "—"}
          </span>
        ),
      },
      {
        id: "match",
        header: "Suspected duplicate of",
        enableSorting: false,
        cell: ({ row }) =>
          row.original.suspectedOriginal === null ? (
            <span className="text-muted-foreground">No local match</span>
          ) : (
            <span className="font-mono text-xs">
              {row.original.suspectedOriginal.displayNo}
            </span>
          ),
      },
      {
        id: "status",
        header: "",
        enableSorting: false,
        cell: () => <StatusBadge status="held" />,
      },
    ],
    [timezone],
  );

  if (db === null || rows === undefined) {
    return (
      <>
        <PageHeader title="Held payments" />
        <PageSkeleton table tableRows={5} />
      </>
    );
  }

  const resolve = async (
    row: HeldPaymentRow,
    resolution: "confirm" | "reject",
  ): Promise<void> => {
    const confirmed = await confirm(
      resolution === "confirm"
        ? {
            title: `Confirm ${formatPKR(row.payment.amountPaisa)} from ${row.studentName}?`,
            description:
              "The cash was genuinely received twice. An official receipt number is allocated now and the amount applies to open invoices.",
            confirmLabel: "Confirm payment",
          }
        : {
            title: `Reject ${formatPKR(row.payment.amountPaisa)} as a duplicate?`,
            description:
              "The entry is voided without ever taking a receipt number — no gap in the book. The record itself is kept.",
            confirmLabel: "Reject duplicate",
            destructive: true,
          },
    );
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await resolveHeldPaymentAction({
        paymentId: row.payment.id,
        resolution,
      });
      if (!result.ok) {
        toast.error(result.error.error.message, {
          description: result.error.error.code,
        });
        return;
      }
      toast.success(
        resolution === "confirm"
          ? `Confirmed — receipt ${result.data.receiptNo ?? ""}`
          : "Rejected as duplicate — never numbered.",
      );
      void sync?.client.syncNow();
      setSelected(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Held payments"
        description="Suspected cross-device duplicates — every entry is real cash until an admin decides. Held entries older than 7 days block the monthly close."
      />
      <DataTable<HeldPaymentRow>
        columns={columns}
        data={rows}
        searchableKeys={["studentName", "admissionNo"]}
        searchPlaceholder="Search student…  ( / )"
        onRowClick={(row) => setSelected(row)}
        initialSorting={[{ id: "collectedAt", desc: true }]}
        emptyState={
          <EmptyState
            icon={ShieldCheckIcon}
            title="Nothing held for review"
            description="Cross-device duplicate suspects appear here after sync."
          />
        }
      />

      <Sheet
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent side="right" className="w-full gap-0 sm:max-w-2xl">
          {selected === null ? null : (
            <>
              <SheetHeader>
                <SheetTitle>
                  Held payment — {selected.studentName}
                </SheetTitle>
                <SheetDescription>
                  {selected.payment.heldReason === "FEE_POSSIBLE_DUPLICATE"
                    ? "Same student, same amount, from a different device within 7 days."
                    : (selected.payment.heldReason ?? "Held for review.")}
                </SheetDescription>
              </SheetHeader>
              <div className="grid flex-1 gap-4 overflow-y-auto px-4 pb-4 sm:grid-cols-2">
                <ComparePanel
                  title="This payment (held)"
                  payment={selected.payment}
                  timezone={timezone}
                  held
                />
                {selected.suspectedOriginal === null ? (
                  <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                    The matching payment is not on this device’s mirror — check
                    the student’s ledger before deciding.
                  </div>
                ) : (
                  <ComparePanel
                    title="Suspected original (confirmed)"
                    payment={selected.suspectedOriginal}
                    timezone={timezone}
                  />
                )}
              </div>
              {canApprove ? (
                <SheetFooter className="flex-row justify-end gap-2 border-t">
                  {!online ? (
                    <p className="me-auto text-xs text-muted-foreground">
                      Resolving needs a connection.
                    </p>
                  ) : null}
                  <Button
                    variant="destructive"
                    disabled={!online || busy}
                    onClick={() => void resolve(selected, "reject")}
                  >
                    Reject duplicate
                  </Button>
                  <Button
                    disabled={!online || busy}
                    onClick={() => void resolve(selected, "confirm")}
                  >
                    Confirm &amp; allocate receipt
                  </Button>
                </SheetFooter>
              ) : (
                <SheetFooter className="border-t">
                  <p className="text-xs text-muted-foreground">
                    Only an admin can resolve held payments.
                  </p>
                </SheetFooter>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

function ComparePanel({
  title,
  payment,
  timezone,
  held = false,
}: {
  title: string;
  payment: PaymentView;
  timezone: string;
  held?: boolean;
}) {
  return (
    <div
      className={
        held
          ? "rounded-md border border-status-held/50 bg-status-held/5 p-4"
          : "rounded-md border p-4"
      }
    >
      <p className="mb-3 text-sm font-medium">{title}</p>
      <div className="mb-3 text-2xl font-semibold tabular-nums">
        {formatPKR(payment.amountPaisa)}
      </div>
      <InfoGrid
        columns={1}
        items={[
          {
            label: "Receipt #",
            value: (
              <span className="font-mono text-xs">{payment.displayNo}</span>
            ),
          },
          {
            label: "Collected",
            value: formatReceiptInstant(payment.collectedAt, timezone),
          },
          {
            label: "Method",
            value:
              PAYMENT_METHOD_LABELS[payment.method as PaymentMethod] ??
              payment.method,
          },
          {
            label: "Device",
            value: (
              <span className="font-mono text-xs">
                {payment.deviceId === null
                  ? "—"
                  : payment.deviceId.slice(0, 8)}
              </span>
            ),
          },
          { label: "Note", value: payment.note ?? "—" },
        ]}
      />
    </div>
  );
}
