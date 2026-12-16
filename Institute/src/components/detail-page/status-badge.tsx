import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/**
 * Domain-status badge over the `--status-*` design tokens (06 §3.2) —
 * attendance chips and fee badges stay themable and dark-mode-correct
 * without per-component overrides. Unknown statuses render neutrally, so
 * new enum members degrade gracefully.
 */

export type DomainStatus =
  | "present"
  | "absent"
  | "late"
  | "leave"
  | "half_day"
  | "paid"
  | "partial"
  | "overdue"
  | "held";

const STATUS_CLASS: Record<DomainStatus, string> = {
  present: "bg-status-present/15 text-status-present",
  absent: "bg-status-absent/15 text-status-absent",
  late: "bg-status-late/15 text-status-late",
  leave: "bg-status-leave/15 text-status-leave",
  half_day: "bg-status-half-day/15 text-status-half-day",
  paid: "bg-status-paid/15 text-status-paid",
  partial: "bg-status-partial/15 text-status-partial",
  overdue: "bg-status-overdue/15 text-status-overdue",
  held: "bg-status-held/15 text-status-held",
};

const STATUS_LABEL: Record<DomainStatus, string> = {
  present: "Present",
  absent: "Absent",
  late: "Late",
  leave: "Leave",
  half_day: "Half day",
  paid: "Paid",
  partial: "Partial",
  overdue: "Overdue",
  held: "Held",
};

function isDomainStatus(status: string): status is DomainStatus {
  return status in STATUS_CLASS;
}

export function StatusBadge({
  status,
  label,
  className,
}: {
  /** Wire enum value (`half_day` style); unknown values render neutral. */
  status: string;
  /** Override the default humanized label. */
  label?: string;
  className?: string;
}) {
  const known = isDomainStatus(status);
  return (
    <Badge
      variant="secondary"
      className={cn(known && STATUS_CLASS[status], className)}
    >
      {label ?? (known ? STATUS_LABEL[status] : status)}
    </Badge>
  );
}
