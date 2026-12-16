"use client";

import type { ColumnDef } from "@tanstack/react-table";
import {
  BanIcon,
  CalendarClockIcon,
  MegaphoneIcon,
  MoreHorizontalIcon,
  PencilIcon,
  SendIcon,
  TimerOffIcon,
  Trash2Icon,
} from "lucide-react";
import * as React from "react";

import { DataTable, DataTableColumnHeader } from "@/components/data-table";
import { StatusBadge } from "@/components/detail-page";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import {
  ANNOUNCEMENT_STATUS_LABEL,
  type AnnouncementListItemDto,
} from "../schemas";
import { ANNOUNCEMENT_STATUS_CLASS, formatInstant } from "./format";

/**
 * Management list (08 §3.3): status, audience summary, channels, reach and
 * read counts per row. Reach comes from 09's notification rows (SMS = unique
 * guardian phones actually fanned out; in-app = teacher users); drafts and
 * schedules show "—" until published.
 */

export interface AnnouncementRowActions {
  onOpen: (row: AnnouncementListItemDto) => void;
  onEdit: (row: AnnouncementListItemDto) => void;
  onSchedule: (row: AnnouncementListItemDto) => void;
  onPublishNow: (row: AnnouncementListItemDto) => void;
  onCancel: (row: AnnouncementListItemDto) => void;
  onExpire: (row: AnnouncementListItemDto) => void;
  onDelete: (row: AnnouncementListItemDto) => void;
}

export function AnnouncementsTable({
  rows,
  canApprove,
  canUpdate,
  canDelete,
  actions,
}: {
  rows: AnnouncementListItemDto[] | undefined;
  canApprove: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  actions: AnnouncementRowActions;
}) {
  const columns = React.useMemo<ColumnDef<AnnouncementListItemDto, never>[]>(
    () => [
      {
        accessorKey: "title",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Title" />
        ),
        cell: ({ row }) => (
          <span className="font-medium">{row.original.title}</span>
        ),
      },
      {
        accessorKey: "status",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Status" />
        ),
        cell: ({ row }) => (
          <StatusBadge
            status={row.original.status}
            label={ANNOUNCEMENT_STATUS_LABEL[row.original.status]}
            className={ANNOUNCEMENT_STATUS_CLASS[row.original.status]}
          />
        ),
      },
      {
        accessorKey: "audienceSummary",
        header: () => <span>Audience</span>,
        cell: ({ row }) => (
          <span
            className="block max-w-56 truncate text-muted-foreground"
            title={row.original.audienceSummary}
          >
            {row.original.audienceSummary}
          </span>
        ),
        enableSorting: false,
      },
      {
        id: "channels",
        header: () => <span>Channels</span>,
        cell: ({ row }) => (
          <div className="flex gap-1">
            <Badge variant="outline">In-app</Badge>
            {row.original.sendSms ? <Badge variant="outline">SMS</Badge> : null}
          </div>
        ),
        enableSorting: false,
      },
      {
        accessorKey: "publishAt",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Publish" />
        ),
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground">
            {formatInstant(row.original.publishAt)}
          </span>
        ),
      },
      {
        id: "reach",
        header: () => <span>Reach</span>,
        cell: ({ row }) => {
          const { smsReach, inAppReach } = row.original;
          if (smsReach === null && inAppReach === null) {
            return <span className="text-muted-foreground">—</span>;
          }
          return (
            <span className="whitespace-nowrap tabular-nums">
              {row.original.sendSms ? `${smsReach ?? 0} SMS · ` : ""}
              {inAppReach ?? 0} in-app
            </span>
          );
        },
        enableSorting: false,
      },
      {
        accessorKey: "readCount",
        header: ({ column }) => (
          <DataTableColumnHeader column={column} title="Reads" />
        ),
        cell: ({ row }) => (
          <span className="tabular-nums">{row.original.readCount}</span>
        ),
      },
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => {
          const item = row.original;
          const isDraft = item.status === "draft";
          const isScheduled = item.status === "scheduled";
          const isPublished = item.status === "published";
          return (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Actions for ${item.title}`}
                >
                  <MoreHorizontalIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => actions.onOpen(item)}>
                  <MegaphoneIcon /> View details
                </DropdownMenuItem>
                {isDraft && canUpdate ? (
                  <DropdownMenuItem onClick={() => actions.onEdit(item)}>
                    <PencilIcon /> Edit draft
                  </DropdownMenuItem>
                ) : null}
                {(isDraft || isScheduled) && canApprove ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => actions.onSchedule(item)}>
                      <CalendarClockIcon />
                      {isScheduled ? "Reschedule…" : "Schedule…"}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => actions.onPublishNow(item)}>
                      <SendIcon /> Publish now
                    </DropdownMenuItem>
                  </>
                ) : null}
                {isScheduled && canApprove ? (
                  <DropdownMenuItem onClick={() => actions.onCancel(item)}>
                    <BanIcon /> Cancel schedule
                  </DropdownMenuItem>
                ) : null}
                {isPublished && canUpdate ? (
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => actions.onExpire(item)}
                  >
                    <TimerOffIcon /> Expire early…
                  </DropdownMenuItem>
                ) : null}
                {(isDraft || item.status === "cancelled") && canDelete ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => actions.onDelete(item)}
                    >
                      <Trash2Icon /> Delete
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          );
        },
        enableSorting: false,
      },
    ],
    [actions, canApprove, canDelete, canUpdate],
  );

  return (
    <DataTable
      columns={columns}
      data={rows}
      searchableKeys={["title", "audienceSummary"]}
      searchPlaceholder="Search announcements…"
      onRowClick={(row) => actions.onOpen(row)}
      emptyState={
        <EmptyState
          icon={MegaphoneIcon}
          title="No announcements yet"
          description="Compose one to reach parents by SMS and teachers in-app."
        />
      }
    />
  );
}
