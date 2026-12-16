"use client";

import type { ColumnDef } from "@tanstack/react-table";
import {
  CircleAlertIcon,
  CircleDashedIcon,
  CirclePauseIcon,
  ClockIcon,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useRecordSyncStatus, type RecordSyncStatus } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

/** Inert stand-in outside a sync scope — never queried (entityId is
 * undefined then), only its stable `name` enters the hook deps. */
const NO_DB = { name: "" } as unknown as OfflineDb;

/**
 * Per-record sync chip (05 §5.4, UI doctrine: "shows a per-record sync chip
 * only when pending/conflicted — calm otherwise"). Renders NOTHING when the
 * record is synced or outside a sync scope.
 */

const CHIP: Record<
  Exclude<RecordSyncStatus, "synced">,
  {
    label: string;
    tooltip: string;
    icon: typeof ClockIcon;
    className: string;
  }
> = {
  pending: {
    label: "Saving",
    tooltip: "Saved on this device — will sync automatically.",
    icon: ClockIcon,
    className: "bg-muted text-muted-foreground",
  },
  parked: {
    label: "Waiting",
    tooltip:
      "Waiting on an earlier failed change to this record — open the sync queue to resolve it.",
    icon: CirclePauseIcon,
    className: "bg-status-late/15 text-status-late",
  },
  held: {
    label: "Held",
    tooltip: "Held for admin review (possible duplicate).",
    icon: CircleDashedIcon,
    className: "bg-status-held/15 text-status-held",
  },
  failed: {
    label: "Failed",
    tooltip: "This change was rejected — open the sync queue to review it.",
    icon: CircleAlertIcon,
    className: "bg-destructive/10 text-destructive",
  },
};

export function RecordSyncChip({
  entityId,
  row,
}: {
  entityId: string | undefined;
  /** Pass the mirror row when at hand so `held`/`_pending` reflect live. */
  row?: MirrorRow;
}) {
  const ctx = useSyncContext();
  const status = useRecordSyncStatus(
    ctx?.db ?? NO_DB,
    ctx === null ? undefined : entityId,
    row,
  );
  if (ctx === null || status === undefined || status === "synced") return null;
  const chip = CHIP[status];
  const Icon = chip.icon;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="secondary" className={chip.className}>
          <Icon aria-hidden="true" />
          {chip.label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{chip.tooltip}</TooltipContent>
    </Tooltip>
  );
}

/**
 * DataTable column helper: a leading chip column for mirror-row lists.
 * The row's `id` is the entity id; override via `getEntityId` when the
 * chip should track a different entity (e.g. a payment's receipt row).
 */
export function syncChipColumn<T extends { id: string }>(options?: {
  getEntityId?: (row: T) => string;
}): ColumnDef<T, unknown> {
  return {
    id: "_sync",
    enableSorting: false,
    enableGlobalFilter: false,
    size: 40,
    header: () => <span className="sr-only">Sync status</span>,
    cell: ({ row }) => (
      <RecordSyncChip
        entityId={options?.getEntityId?.(row.original) ?? row.original.id}
        row={row.original}
      />
    ),
  };
}
