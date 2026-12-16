"use client";

import type { ColumnDef } from "@tanstack/react-table";
import {
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SchoolIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import * as React from "react";

import {
  DataTable,
  DataTableColumnHeader,
  syncChipColumn,
} from "@/components/data-table";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import type { ClassStructureRow, SectionSummary } from "../types";

/**
 * The /classes structure list: one row per class, sections INLINE with
 * capacity + live enrolled count from the mirror, and the 07 §1.7 advisory
 * over-capacity warning. Presentational on purpose (unit-testable) — the
 * screen wires Dexie data and mutation callbacks.
 */

export interface ClassesStructureTableProps {
  /** `undefined` while the mirror loads (skeleton). */
  rows: ClassStructureRow[] | undefined;
  canEdit: boolean;
  canDelete: boolean;
  /** Deletes are online-only (07 §1.5) — disabled with a tooltip offline. */
  online: boolean;
  onAddClass: () => void;
  onEditClass: (row: ClassStructureRow) => void;
  onDeleteClass: (row: ClassStructureRow) => void;
  onAddSection: (row: ClassStructureRow) => void;
  onEditSection: (row: ClassStructureRow, summary: SectionSummary) => void;
  onDeleteSection: (row: ClassStructureRow, summary: SectionSummary) => void;
}

interface TableRow extends ClassStructureRow {
  /** Flattened for the search box. */
  name: string;
  sectionNames: string;
  [key: string]: unknown;
}

export function ClassesStructureTable(props: ClassesStructureTableProps) {
  const {
    rows,
    canEdit,
    canDelete,
    online,
    onAddClass,
    onEditClass,
    onDeleteClass,
    onAddSection,
    onEditSection,
    onDeleteSection,
  } = props;

  const data: TableRow[] | undefined = React.useMemo(
    () =>
      rows?.map((row) => ({
        ...row,
        name: row.klass.name,
        sectionNames: row.sections.map((s) => s.section.name).join(" "),
      })),
    [rows],
  );

  const columns = React.useMemo<ColumnDef<TableRow, never>[]>(() => {
    const defs: ColumnDef<TableRow, never>[] = [
      syncChipColumn<TableRow>(),
      {
        accessorKey: "name",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Class" />
        ),
        cell: ({ row }) => (
          <div className="flex flex-col">
            <span className="font-medium">{row.original.klass.name}</span>
            <span className="text-xs text-muted-foreground">
              Level {row.original.klass.level_order}
            </span>
          </div>
        ),
      },
      {
        id: "sections",
        header: "Sections (enrolled / capacity)",
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex flex-wrap items-center gap-1.5">
            {row.original.sections.length === 0 ? (
              <span className="text-sm text-muted-foreground">
                No sections yet
              </span>
            ) : (
              row.original.sections.map((summary) => (
                <SectionChip
                  key={summary.section.id}
                  summary={summary}
                  canEdit={canEdit}
                  onEdit={() => onEditSection(row.original, summary)}
                />
              ))
            )}
            {canEdit ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-muted-foreground"
                onClick={(event) => {
                  event.stopPropagation();
                  onAddSection(row.original);
                }}
              >
                <PlusIcon className="size-3.5" aria-hidden="true" />
                Section
              </Button>
            ) : null}
          </div>
        ),
      },
      {
        id: "enrolled",
        header: "Enrolled",
        enableSorting: false,
        cell: ({ row }) => (
          <span
            className={cn(
              "text-sm tabular-nums",
              row.original.sections.some((s) => s.overCapacity) &&
                "font-medium text-status-late",
            )}
          >
            {row.original.totalEnrolled} / {row.original.totalCapacity}
          </span>
        ),
      },
    ];
    if (canEdit || canDelete) {
      defs.push({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableSorting: false,
        cell: ({ row }) => (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label={`Actions for ${row.original.klass.name}`}
                onClick={(event) => event.stopPropagation()}
              >
                <MoreHorizontalIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canEdit ? (
                <DropdownMenuItem onSelect={() => onEditClass(row.original)}>
                  <PencilIcon aria-hidden="true" /> Edit class
                </DropdownMenuItem>
              ) : null}
              {canDelete ? (
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!online}
                  onSelect={() => onDeleteClass(row.original)}
                >
                  <Trash2Icon aria-hidden="true" />
                  {online ? "Delete class" : "Delete class (requires connection)"}
                </DropdownMenuItem>
              ) : null}
              {canDelete
                ? row.original.sections.map((summary) => (
                    <DropdownMenuItem
                      key={summary.section.id}
                      variant="destructive"
                      disabled={!online}
                      onSelect={() => onDeleteSection(row.original, summary)}
                    >
                      <Trash2Icon aria-hidden="true" />
                      Delete section {summary.section.name}
                    </DropdownMenuItem>
                  ))
                : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      });
    }
    return defs;
  }, [
    canEdit,
    canDelete,
    online,
    onAddSection,
    onEditClass,
    onEditSection,
    onDeleteClass,
    onDeleteSection,
  ]);

  return (
    <DataTable<TableRow>
      columns={columns}
      data={data}
      searchableKeys={["name", "sectionNames"]}
      searchPlaceholder="Search classes…"
      initialSorting={[]}
      emptyState={
        <EmptyState
          icon={SchoolIcon}
          title="No classes yet"
          description="Add your first class (grade level), then its sections."
          action={
            canEdit ? (
              <Button onClick={onAddClass}>
                <PlusIcon aria-hidden="true" /> Add class
              </Button>
            ) : undefined
          }
        />
      }
    />
  );
}

function SectionChip({
  summary,
  canEdit,
  onEdit,
}: {
  summary: SectionSummary;
  canEdit: boolean;
  onEdit: () => void;
}) {
  const { section, enrolled, overCapacity } = summary;
  const chip = (
    <Badge
      variant="outline"
      role={canEdit ? "button" : undefined}
      tabIndex={canEdit ? 0 : undefined}
      onClick={(event) => {
        event.stopPropagation();
        if (canEdit) onEdit();
      }}
      onKeyDown={(event) => {
        if (canEdit && event.key === "Enter") {
          event.stopPropagation();
          onEdit();
        }
      }}
      className={cn(
        "gap-1 tabular-nums",
        canEdit && "cursor-pointer hover:bg-accent",
        overCapacity && "border-status-late text-status-late",
      )}
      data-testid={`section-chip-${section.id}`}
    >
      {section.name} · {enrolled}/{section.capacity}
      {overCapacity ? (
        <TriangleAlertIcon className="size-3" aria-hidden="true" />
      ) : null}
    </Badge>
  );
  if (!overCapacity) return chip;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{chip}</TooltipTrigger>
      <TooltipContent>
        Over capacity: {enrolled} enrolled for {section.capacity} seats.
        Capacity is advisory — consider a transfer or a bigger room.
      </TooltipContent>
    </Tooltip>
  );
}
