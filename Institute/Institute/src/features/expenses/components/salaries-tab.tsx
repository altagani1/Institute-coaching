"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
  BanknoteIcon,
  CheckCheckIcon,
  DownloadIcon,
  PencilIcon,
  PlayIcon,
} from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { FormDialog, FormRow, MoneyInput } from "@/components/forms";
import { useConfirm } from "@/components/confirm";
import { StatusBadge } from "@/components/detail-page/status-badge";
import { EmptyState } from "@/components/states/empty-state";
import { Button } from "@/components/ui/button";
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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatPKR, paisaFromJSON } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";

import {
  approvePayslipsAction,
  payPayslipAction,
  processTeacherSalaryAction,
  updatePayslipAction,
} from "../actions";
import { usePayslips } from "../hooks";
import {
  computeNetPaisa,
  formatPeriod,
  NonNegativePaisaStringSchema,
  PAYSLIP_STATUS_LABEL,
  type PeriodKey,
} from "../schemas";
import type { PayslipListRow } from "../types";

/**
 * Salaries tab — the payroll screen (08 §2.2, SA-driven, deliberately not a
 * cron). Month header → `processTeacherSalary` drafts one payslip per
 * active teacher; per-teacher allowances/deductions edit on DRAFTS only;
 * bulk approve locks figures; pay (with confirm) creates the linked expense
 * voucher atomically and unlocks the slip PDF download.
 *
 * Reads are live over the ADMIN mirror (payslips are category R — the admin
 * bucket pulls them; receptionists carry no salary rows and never see this
 * tab). Every action is online-only and follows with `syncNow()`.
 */

const editSlipSchema = z.object({
  allowancesPaisa: NonNegativePaisaStringSchema.or(z.literal("")),
  deductionsPaisa: NonNegativePaisaStringSchema.or(z.literal("")),
});
type EditSlipValues = z.infer<typeof editSlipSchema>;

function paisa(value: string): bigint {
  return value === "" ? 0n : paisaFromJSON(value);
}

export function SalariesTab({
  db,
  period,
}: {
  db: OfflineDb;
  period: PeriodKey;
}) {
  const sync = useSyncContext();
  const online = useOnlineStatus();
  const canApprove = usePermission("expenses:approve");
  const confirm = useConfirm();

  const payslips = usePayslips(db, period);
  const [busy, setBusy] = React.useState(false);
  const [editing, setEditing] = React.useState<PayslipListRow | null>(null);

  const form = useForm<EditSlipValues>({
    resolver: zodResolver(editSlipSchema),
    defaultValues: { allowancesPaisa: "", deductionsPaisa: "" },
  });

  const drafts = React.useMemo(
    () => (payslips ?? []).filter((slip) => slip.status === "draft"),
    [payslips],
  );

  const totals = React.useMemo(() => {
    let net = 0n;
    let paid = 0n;
    for (const slip of payslips ?? []) {
      net += paisaFromJSON(slip.net_paisa);
      if (slip.status === "paid") paid += paisaFromJSON(slip.net_paisa);
    }
    return { net, paid };
  }, [payslips]);

  const afterAction = () => void sync?.client.syncNow();

  const handleProcess = async () => {
    setBusy(true);
    try {
      const result = await processTeacherSalaryAction({ period });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      toast.success(
        `Drafted ${result.data.payslipsCreated} payslip(s) for ${formatPeriod(period)}.`,
      );
      afterAction();
    } finally {
      setBusy(false);
    }
  };

  const handleBulkApprove = async () => {
    const confirmed = await confirm({
      title: `Approve ${drafts.length} draft payslip(s)?`,
      description: "Figures lock on approval — edits require reprocessing advice.",
      confirmLabel: "Approve all",
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await approvePayslipsAction({
        payslipIds: drafts.map((slip) => slip.id),
      });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      toast.success(`Approved ${result.data.approvedIds.length} payslip(s).`);
      afterAction();
    } finally {
      setBusy(false);
    }
  };

  const handleApproveOne = async (slip: PayslipListRow) => {
    setBusy(true);
    try {
      const result = await approvePayslipsAction({ payslipIds: [slip.id] });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      toast.success(`Approved — ${slip.teacher_name}.`);
      afterAction();
    } finally {
      setBusy(false);
    }
  };

  const handlePay = async (slip: PayslipListRow) => {
    const confirmed = await confirm({
      title: `Pay ${slip.teacher_name} ${formatPKR(paisaFromJSON(slip.net_paisa))}?`,
      description:
        "Creates the salary expense voucher in the cash book. This cannot be undone.",
      confirmLabel: "Pay salary",
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await payPayslipAction({
        payslipId: slip.id,
        method: "cash",
        methodRef: "",
      });
      if (!result.ok) {
        toast.error(result.error.error.message);
        return;
      }
      toast.success(`Paid — voucher ${result.data.voucherNo}.`);
      afterAction();
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (slip: PayslipListRow) => {
    setEditing(slip);
    form.reset({
      allowancesPaisa:
        slip.allowances_paisa === "0" ? "" : slip.allowances_paisa,
      deductionsPaisa:
        slip.deductions_paisa === "0" ? "" : slip.deductions_paisa,
    });
  };

  if (!canApprove) {
    return (
      <EmptyState
        icon={BanknoteIcon}
        title="Payroll is admin-only"
        description="Salary processing and payslips are restricted to administrators."
      />
    );
  }

  const hasSlips = payslips !== undefined && payslips.length > 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm text-muted-foreground">
          {hasSlips ? (
            <>
              Net {formatPKR(totals.net)} · paid {formatPKR(totals.paid)}
            </>
          ) : (
            "No payslips drafted for this month yet."
          )}
        </div>
        <div className="ms-auto flex gap-2">
          {drafts.length > 0 ? (
            <Button
              variant="outline"
              disabled={!online || busy}
              onClick={() => void handleBulkApprove()}
            >
              <CheckCheckIcon /> Approve all drafts ({drafts.length})
            </Button>
          ) : null}
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  disabled={!online || busy}
                  onClick={() => void handleProcess()}
                >
                  <PlayIcon /> Process {formatPeriod(period)}
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              Drafts a payslip per active teacher from their salary terms.
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {!hasSlips ? (
        payslips === undefined ? null : (
          <EmptyState
            icon={BanknoteIcon}
            title={`Process salaries for ${formatPeriod(period)}`}
            description="Drafts prefill each teacher's gross from salary terms; allowances and deductions are entered per teacher before approval."
          />
        )
      ) : (
        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Teacher</TableHead>
                <TableHead className="text-right">Gross</TableHead>
                <TableHead className="text-right">Allowances</TableHead>
                <TableHead className="text-right">Deductions</TableHead>
                <TableHead className="text-right">Net</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-36 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payslips.map((slip) => (
                <TableRow key={slip.id}>
                  <TableCell>
                    <span className="font-medium">{slip.teacher_name}</span>
                    {slip.employee_no === null ? null : (
                      <span className="ms-2 font-mono text-xs text-muted-foreground">
                        {slip.employee_no}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatPKR(paisaFromJSON(slip.gross_paisa))}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatPKR(paisaFromJSON(slip.allowances_paisa))}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatPKR(paisaFromJSON(slip.deductions_paisa))}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {formatPKR(paisaFromJSON(slip.net_paisa))}
                  </TableCell>
                  <TableCell>
                    <StatusBadge
                      status={slip.status}
                      label={PAYSLIP_STATUS_LABEL[slip.status]}
                    />
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      {slip.status === "draft" ? (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Edit ${slip.teacher_name}'s payslip`}
                            disabled={!online || busy}
                            onClick={() => openEdit(slip)}
                          >
                            <PencilIcon />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Approve ${slip.teacher_name}'s payslip`}
                            disabled={!online || busy}
                            onClick={() => void handleApproveOne(slip)}
                          >
                            <CheckCheckIcon />
                          </Button>
                        </>
                      ) : null}
                      {slip.status === "approved" ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Pay ${slip.teacher_name}`}
                          disabled={!online || busy}
                          onClick={() => void handlePay(slip)}
                        >
                          <BanknoteIcon />
                        </Button>
                      ) : null}
                      {slip.status === "paid" ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Download ${slip.teacher_name}'s payslip`}
                          disabled={!online}
                          asChild
                        >
                          <a
                            href={`/api/v1/exports/salary-slips/${slip.id}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <DownloadIcon />
                          </a>
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <FormDialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
        title={
          editing === null
            ? "Edit payslip"
            : `${editing.teacher_name} — ${formatPeriod(period)}`
        }
        description={
          editing === null
            ? undefined
            : `Gross ${formatPKR(paisaFromJSON(editing.gross_paisa))} · net updates as you type.`
        }
        form={form}
        submitLabel="Save figures"
        onSubmit={async (values) => {
          if (editing === null) return;
          const net = computeNetPaisa(
            paisaFromJSON(editing.gross_paisa),
            paisa(values.allowancesPaisa),
            paisa(values.deductionsPaisa),
          );
          if (net < 0n) {
            toast.error("Deductions cannot exceed gross plus allowances.");
            return;
          }
          const result = await updatePayslipAction({
            payslipId: editing.id,
            allowancesPaisa:
              values.allowancesPaisa === "" ? "0" : values.allowancesPaisa,
            deductionsPaisa:
              values.deductionsPaisa === "" ? "0" : values.deductionsPaisa,
          });
          if (result.ok) {
            toast.success(`Net ${formatPKR(paisaFromJSON(result.data.netPaisa))}.`);
            afterAction();
          }
          return result;
        }}
      >
        <FormRow>
          <FormField
            control={form.control}
            name="allowancesPaisa"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Allowances</FormLabel>
                <FormControl>
                  <MoneyInput value={field.value} onValueChange={field.onChange} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="deductionsPaisa"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Deductions</FormLabel>
                <FormControl>
                  <MoneyInput value={field.value} onValueChange={field.onChange} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
      </FormDialog>
    </div>
  );
}
