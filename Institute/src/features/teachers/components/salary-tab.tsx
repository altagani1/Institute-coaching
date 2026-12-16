"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { BanknoteIcon, CalendarClockIcon, WalletIcon } from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { DatePicker, FormDialog, MoneyInput } from "@/components/forms";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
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
import { formatCivil, type CivilDate } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";

import { reviseSalaryAction } from "../actions";
import { useSalaryHistory } from "../hooks";
import {
  activeRevision,
  nextScheduledRevision,
  salaryRevisionSchema,
  type SalaryRevisionInput,
} from "../schemas";
import type { TeacherRow } from "../types";

/**
 * Salary TERMS only (07 §4.1): current `monthly_salary_paisa` + the
 * `teacher_salary_revisions` history with effective dates. Admin-only tab;
 * revising is an ONLINE Server Action (07 §4.3 — the same transaction moves
 * the current salary). Payslips/disbursement belong to `expenses` (Stage E)
 * — placeholder card links ahead.
 */
export function SalaryTab({
  db,
  teacher,
  today,
}: {
  db: OfflineDb;
  teacher: TeacherRow;
  today: string;
}) {
  const history = useSalaryHistory(db, teacher.id);
  const online = useOnlineStatus();
  const [dialogOpen, setDialogOpen] = React.useState(false);

  const current = BigInt(teacher.monthly_salary_paisa || "0");
  const active = history === undefined ? undefined : activeRevision(history, today);
  const scheduled =
    history === undefined ? undefined : nextScheduledRevision(history, today);

  const reviseButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>
          <Button size="sm" disabled={!online} onClick={() => setDialogOpen(true)}>
            <BanknoteIcon /> Revise salary
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {online
          ? "Adds a dated revision to the history"
          : "Requires connection — salary changes are recorded on the server"}
      </TooltipContent>
    </Tooltip>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Current monthly salary
            </CardTitle>
          </CardHeader>
          <CardContent className="flex items-end justify-between gap-2">
            <div className="flex flex-col gap-1">
              <span className="text-2xl font-semibold tabular-nums">
                {formatPKR(current)}
              </span>
              <span className="text-xs text-muted-foreground">
                {active === undefined
                  ? "Set at onboarding — no revision in effect"
                  : `Since ${formatCivil(active.effective_from as CivilDate, "medium")}`}
              </span>
              {scheduled !== undefined ? (
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <CalendarClockIcon className="size-3.5" />
                  {formatPKR(BigInt(scheduled.monthly_salary_paisa))} scheduled
                  from {formatCivil(scheduled.effective_from as CivilDate, "medium")}
                </span>
              ) : null}
            </div>
            {reviseButton}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <WalletIcon className="size-4" /> Payroll & payslips
            </CardTitle>
            <CardDescription>
              Monthly payslips and salary disbursement arrive with the Finance
              stage — they will appear here and in{" "}
              <Link href="/expenses" className="underline underline-offset-2">
                Expenses
              </Link>
              .
            </CardDescription>
          </CardHeader>
        </Card>
      </div>

      {history === undefined ? (
        <Skeleton className="h-40 w-full" />
      ) : history.length === 0 ? (
        <p className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          No salary revisions yet — the history starts with the first revision.
        </p>
      ) : (
        <div className="overflow-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Effective from</TableHead>
                <TableHead className="text-right">Monthly salary</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    {formatCivil(row.effective_from as CivilDate, "medium")}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatPKR(BigInt(row.monthly_salary_paisa))}
                  </TableCell>
                  <TableCell className="max-w-56 truncate">
                    {row.reason ?? "—"}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {row.id === active?.id
                      ? "In effect"
                      : row.effective_from > today
                        ? "Scheduled"
                        : "Superseded"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <ReviseSalaryDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        teacherId={teacher.id}
        teacherName={teacher.full_name}
        today={today}
      />
    </div>
  );
}

function ReviseSalaryDialog({
  open,
  onOpenChange,
  teacherId,
  teacherName,
  today,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  teacherId: string;
  teacherName: string;
  today: string;
}) {
  const sync = useSyncContext();
  const form = useForm<SalaryRevisionInput>({
    resolver: zodResolver(salaryRevisionSchema),
    defaultValues: { effectiveFrom: today, monthlySalaryPaisa: "", reason: "" },
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Revise salary — ${teacherName}`}
      description="Appends a dated revision; the current salary follows the latest effective one."
      form={form}
      submitLabel="Record revision"
      onSubmit={async (values) => {
        const result = await reviseSalaryAction(teacherId, values);
        if (result.ok) {
          toast.success(
            result.data.effectiveNow
              ? `Salary updated to ${formatPKR(BigInt(result.data.currentSalaryPaisa))}`
              : "Revision scheduled",
          );
          void sync?.client.syncNow();
        }
        return result;
      }}
    >
      <FormField
        control={form.control}
        name="monthlySalaryPaisa"
        render={({ field }) => (
          <FormItem>
            <FormLabel>New monthly salary</FormLabel>
            <FormControl>
              <MoneyInput value={field.value} onValueChange={field.onChange} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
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
      <FormField
        control={form.control}
        name="reason"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Reason</FormLabel>
            <FormControl>
              <Input placeholder="e.g. Annual increment" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
