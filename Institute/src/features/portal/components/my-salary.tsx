"use client";

import { DownloadIcon, WalletIcon } from "lucide-react";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPKR } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";

import {
  useOwnPayslips,
  useOwnTeacher,
  usePortalScope,
} from "@/features/portal/hooks";
import { formatPeriodLabel } from "@/features/portal/portal-core";

/**
 * `/portal/salary` (07 §7.2): the teacher's OWN payslips from the mirror
 * (`salary_payslips` is in the teacher pull bucket, sync spec §5 — reads
 * work offline). The PDF is the salary-slips export route, which enforces
 * the (own) scope server-side and only renders PAID slips (08 §2.2) — so
 * the download button mirrors exactly that: paid + online.
 */

const STATUS_VARIANT: Record<string, "default" | "secondary" | "outline"> = {
  paid: "default",
  approved: "secondary",
  draft: "outline",
};

export function MySalary() {
  const scope = usePortalScope();
  const teacher = useOwnTeacher(scope);
  const payslips = useOwnPayslips(scope?.db, teacher?.id);
  const online = useOnlineStatus();

  if (payslips === undefined) {
    return <Skeleton className="h-48 w-full" />;
  }

  if (payslips.length === 0) {
    return (
      <EmptyState
        icon={WalletIcon}
        title="No payslips yet"
        description="Payslips appear here once the institute runs payroll for you."
      />
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Period</TableHead>
          <TableHead>Status</TableHead>
          <TableHead className="text-right">Gross</TableHead>
          <TableHead className="text-right">Net</TableHead>
          <TableHead className="text-right">
            <span className="sr-only">Download</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {payslips.map((slip) => (
          <TableRow key={slip.id}>
            <TableCell className="font-medium">
              {formatPeriodLabel(slip.period)}
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[slip.status] ?? "outline"}>
                {slip.status}
              </Badge>
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatPKR(slip.grossPaisa)}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatPKR(slip.netPaisa)}
            </TableCell>
            <TableCell className="text-right">
              {slip.downloadable ? (
                <Button
                  asChild={online}
                  variant="ghost"
                  size="sm"
                  disabled={!online}
                  title={online ? undefined : "Requires connection"}
                >
                  {online ? (
                    <a
                      href={`/api/v1/exports/salary-slips/${slip.id}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <DownloadIcon /> PDF
                    </a>
                  ) : (
                    <>
                      <DownloadIcon /> PDF
                    </>
                  )}
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">
                  available when paid
                </span>
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
