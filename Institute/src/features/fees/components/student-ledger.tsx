"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
  BadgePercentIcon,
  BanknoteIcon,
  PrinterIcon,
  Undo2Icon,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { FormDialog } from "@/components/forms";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatPKR, type Paisa } from "@/lib/money";
import { cn } from "@/lib/utils";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";

import { voidPaymentAction } from "@/features/fees/actions";
import type { LedgerLine } from "@/features/fees/dues-core";
import {
  useFeesSettings,
  useStudentDiscounts,
  useStudentHeader,
  useStudentLedger,
} from "@/features/fees/hooks";
import {
  VoidPaymentInputSchema,
  DISCOUNT_REASON_LABEL,
  type DiscountReason,
} from "@/features/fees/schemas";
import { formatReceiptInstant } from "@/features/fees/schemas/receipt";

import { DiscountSheet } from "./discount-sheet";
import { ReceiptDialog } from "./receipt-dialog";

/**
 * STUDENT LEDGER (08 §1.8): the chronological statement — invoices as
 * debits, payments as credits with receipt links, voids struck through,
 * running balance — computed live from the mirror (works offline). The
 * unallocated-remainder credit closes the statement as its own line, never
 * netted. Standalone at `/fees/students/[id]` and embedded as the profile's
 * Fees tab (app-layer composition seam).
 */
export function StudentLedger({
  db,
  studentId,
  embedded = false,
}: {
  db: OfflineDb;
  studentId: string;
  embedded?: boolean;
}) {
  const online = useOnlineStatus();
  const canApprove = usePermission("fees:approve");
  const { timezone } = useFeesSettings(db);
  const header = useStudentHeader(db, studentId);
  const ledger = useStudentLedger(db, studentId);
  const discounts = useStudentDiscounts(db, studentId);

  const [receiptPaymentId, setReceiptPaymentId] = React.useState<string | null>(null);
  const [voidTarget, setVoidTarget] = React.useState<LedgerLine | null>(null);
  const [discountOpen, setDiscountOpen] = React.useState(false);

  if (ledger === undefined) {
    return <PageSkeleton statCards={4} table tableRows={6} />;
  }
  if (header === undefined) {
    return (
      <EmptyState
        title="Student not found"
        description="This record may not have synced to this device yet."
      />
    );
  }

  return (
    <div className="space-y-4">
      {embedded ? null : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold">{header.name}</h2>
            <p className="text-sm text-muted-foreground">
              {[header.admissionNo, header.classLabel].filter(Boolean).join(" · ")}
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <SummaryCard title="Total billed" value={ledger.totalBilledPaisa} />
        <SummaryCard title="Total paid" value={ledger.totalPaidPaisa} />
        <SummaryCard
          title="Balance due"
          value={ledger.outstandingPaisa}
          emphasis={ledger.outstandingPaisa > 0n ? "due" : undefined}
        />
        <SummaryCard
          title="Advance credit"
          value={ledger.creditPaisa}
          emphasis={ledger.creditPaisa > 0n ? "credit" : undefined}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button asChild>
          <Link href={`/fees?student=${studentId}`}>
            <BanknoteIcon />
            Record payment
          </Link>
        </Button>
        {canApprove ? (
          <Button
            variant="outline"
            disabled={!online}
            title={online ? undefined : "Requires connection"}
            onClick={() => setDiscountOpen(true)}
          >
            <BadgePercentIcon />
            Apply discount
          </Button>
        ) : null}
      </div>

      {discounts !== undefined && discounts.length > 0 ? (
        <div className="rounded-md border px-3 py-2 text-sm">
          <p className="mb-1 text-xs font-medium text-muted-foreground">
            Discounts &amp; scholarships
          </p>
          <ul className="space-y-0.5">
            {discounts.map((discount) => (
              <li key={discount.id} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">
                  {DISCOUNT_REASON_LABEL[discount.reason as DiscountReason] ??
                    discount.reason}
                </span>
                <span className="text-muted-foreground">
                  {discount.kind === "percent" && discount.percentBp !== null
                    ? `${(discount.percentBp / 100).toLocaleString()}%`
                    : discount.amountPaisa !== null
                      ? formatPKR(discount.amountPaisa)
                      : ""}
                  {" · from "}
                  {discount.effectiveFrom}
                  {discount.effectiveTo === null ? "" : ` to ${discount.effectiveTo}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {ledger.lines.length === 0 ? (
        <EmptyState
          title="No fee activity yet"
          description="Invoices and payments will appear here as they happen."
        />
      ) : (
        <div className="max-h-[60vh] overflow-auto rounded-md border">
          <Table>
            <TableHeader className="sticky top-0 z-10 bg-background">
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Ref #</TableHead>
                <TableHead>Description</TableHead>
                <TableHead className="text-right">Debit</TableHead>
                <TableHead className="text-right">Credit</TableHead>
                <TableHead className="text-right">Balance</TableHead>
                <TableHead className="w-20">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ledger.lines.map((line) => (
                <TableRow
                  key={line.key}
                  data-pending={line.pending}
                  className={cn(
                    line.voided && "text-muted-foreground",
                    "data-[pending=true]:border-s-2 data-[pending=true]:border-s-muted-foreground/40 data-[pending=true]:border-dashed",
                  )}
                >
                  <TableCell className="whitespace-nowrap text-xs">
                    {line.date === ""
                      ? "—"
                      : line.date.length === 10
                        ? line.date
                        : formatReceiptInstant(line.date, timezone)}
                  </TableCell>
                  <TableCell>
                    <span className={cn("font-mono text-xs", line.voided && "line-through")}>
                      {line.refNo === "" ? "—" : line.refNo}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className={cn(line.voided && "line-through")}>
                      {line.label}
                    </span>{" "}
                    {line.held ? <StatusBadge status="held" /> : null}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {line.debitPaisa === null ? "" : formatPKR(line.debitPaisa)}
                  </TableCell>
                  <TableCell
                    className={cn(
                      "text-right tabular-nums",
                      line.voided && "line-through",
                    )}
                  >
                    {line.creditPaisa === null ? "" : formatPKR(line.creditPaisa)}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {formatPKR(line.balancePaisa)}
                  </TableCell>
                  <TableCell>
                    {line.kind === "payment" && line.paymentId !== undefined ? (
                      <span className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="View receipt"
                          onClick={() => setReceiptPaymentId(line.paymentId ?? null)}
                        >
                          <PrinterIcon />
                        </Button>
                        {canApprove && line.status === "confirmed" ? (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Void payment"
                            disabled={!online}
                            title={online ? "Void (admin)" : "Requires connection"}
                            onClick={() => setVoidTarget(line)}
                          >
                            <Undo2Icon />
                          </Button>
                        ) : null}
                      </span>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
              {ledger.creditPaisa > 0n ? (
                <TableRow className="bg-status-paid/5">
                  <TableCell colSpan={4} />
                  <TableCell className="text-right text-sm font-medium text-status-paid">
                    Advance credit
                  </TableCell>
                  <TableCell className="text-right font-semibold tabular-nums text-status-paid">
                    {formatPKR(ledger.creditPaisa)}
                  </TableCell>
                  <TableCell />
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      )}

      <ReceiptDialog
        db={db}
        paymentId={receiptPaymentId}
        onClose={() => setReceiptPaymentId(null)}
      />
      <VoidPaymentDialog target={voidTarget} onClose={() => setVoidTarget(null)} />
      <DiscountSheet
        studentId={studentId}
        studentName={header.name}
        timezone={timezone}
        open={discountOpen}
        onOpenChange={setDiscountOpen}
      />
    </div>
  );
}

function SummaryCard({
  title,
  value,
  emphasis,
}: {
  title: string;
  value: Paisa;
  emphasis?: "due" | "credit";
}) {
  return (
    <Card className="gap-2 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-xs font-medium text-muted-foreground">
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        <div
          className={cn(
            "text-xl font-semibold tabular-nums",
            emphasis === "due" && "text-status-overdue",
            emphasis === "credit" && "text-status-paid",
          )}
        >
          {formatPKR(value)}
        </div>
      </CardContent>
    </Card>
  );
}

/* -------------------------------------------------------------------------- *
 * Void payment (08 §1.12 required case — compensating, receipt retained)
 * -------------------------------------------------------------------------- */

const voidFormSchema = VoidPaymentInputSchema.pick({ reason: true });
type VoidFormValues = z.infer<typeof voidFormSchema>;

function VoidPaymentDialog({
  target,
  onClose,
}: {
  target: LedgerLine | null;
  onClose: () => void;
}) {
  const sync = useSyncContext();
  const form = useForm<VoidFormValues>({
    resolver: zodResolver(voidFormSchema),
    defaultValues: { reason: "" },
  });

  return (
    <FormDialog<VoidFormValues>
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Void payment ${target?.refNo ?? ""}?`}
      description="The receipt number stays in the book as a VOID entry; the invoices it paid reopen. This cannot be undone."
      form={form}
      submitLabel="Void payment"
      onSubmit={async (values) => {
        if (target?.paymentId === undefined) return undefined;
        return voidPaymentAction({ paymentId: target.paymentId, reason: values.reason });
      }}
      onSuccess={() => {
        toast.success("Payment voided — invoices reopened.");
        void sync?.client.syncNow();
        onClose();
      }}
    >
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
