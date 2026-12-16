"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudOffIcon, PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/states/empty-state";
import { Button } from "@/components/ui/button";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";

import {
  cancelAnnouncementAction,
  deleteAnnouncementDraftAction,
  expireAnnouncementAction,
  getAnnouncementDetailAction,
  listAnnouncementsAction,
  publishAnnouncementNowAction,
} from "../actions";
import { useOfflineDb } from "../hooks";
import type { AnnouncementDetailDto, AnnouncementListItemDto } from "../schemas";
import { AnnouncementsTable } from "./announcements-table";
import { ComposeSheet } from "./compose-sheet";
import { PublishedReader } from "./published-reader";
import { ScheduleDialog } from "./schedule-dialog";

/**
 * /announcements (08 §3.3; permissions row 9):
 *
 * - admin/receptionist ONLINE → management surface: list with status/
 *   audience/reach/read columns (Server-Action read over the category-O
 *   notification stats), composer, lifecycle actions;
 * - teachers (read-only role) and ANYONE OFFLINE → the reader: published
 *   announcements from the Dexie mirror (category R — offline-readable by
 *   design), with fire-and-forget read receipts when online.
 */

export const announcementKeys = {
  all: ["announcements"] as const,
  list: () => [...announcementKeys.all, "list"] as const,
  detail: (id: string) => [...announcementKeys.all, "detail", id] as const,
};

export function AnnouncementsScreen() {
  const db = useOfflineDb();
  const online = useOnlineStatus();
  const router = useRouter();
  const confirm = useConfirm();
  const queryClient = useQueryClient();

  const canCreate = usePermission("announcements:create");
  const canApprove = usePermission("announcements:approve");
  const canUpdate = usePermission("announcements:update");
  const canDelete = usePermission("announcements:delete");

  const manages = canCreate; // admin + receptionist; teachers read only

  const listQuery = useQuery({
    queryKey: announcementKeys.list(),
    queryFn: async () => {
      const result = await listAnnouncementsAction();
      if (!result.ok) {
        throw Object.assign(new Error(result.error.error.message), {
          code: result.error.error.code,
        });
      }
      return result.data;
    },
    enabled: online && manages,
  });
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: announcementKeys.all });
  };

  const [composeOpen, setComposeOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AnnouncementDetailDto | null>(
    null,
  );
  const [scheduling, setScheduling] =
    React.useState<AnnouncementListItemDto | null>(null);

  const openCompose = (): void => {
    setEditing(null);
    setComposeOpen(true);
  };

  const openEdit = async (row: AnnouncementListItemDto): Promise<void> => {
    const result = await getAnnouncementDetailAction({ announcementId: row.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    setEditing(result.data);
    setComposeOpen(true);
  };

  const publishNow = async (row: AnnouncementListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Publish '${row.title}' now?`,
      description: row.sendSms
        ? "Guardian SMS fan-out starts immediately and cannot be recalled."
        : "It becomes visible to its audience immediately.",
      confirmLabel: "Publish",
    });
    if (!confirmed) return;
    const result = await publishAnnouncementNowAction({
      announcementId: row.id,
    });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Announcement published — fan-out started.");
    refresh();
  };

  const cancelSchedule = async (row: AnnouncementListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Cancel the schedule for '${row.title}'?`,
      description: "The announcement returns to nothing-sent state (cancelled).",
      confirmLabel: "Cancel schedule",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await cancelAnnouncementAction({ announcementId: row.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Schedule cancelled.");
    refresh();
  };

  const expireEarly = async (row: AnnouncementListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Expire '${row.title}' early?`,
      description:
        "Readers stop seeing it immediately. Already-sent SMS cannot be recalled.",
      confirmLabel: "Expire",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await expireAnnouncementAction({ announcementId: row.id });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Announcement expired.");
    refresh();
  };

  const deleteDraft = async (row: AnnouncementListItemDto): Promise<void> => {
    const confirmed = await confirm({
      title: `Delete '${row.title}'?`,
      description: "Drafts and cancelled announcements only — nothing was sent.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteAnnouncementDraftAction({
      announcementId: row.id,
    });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Announcement deleted.");
    refresh();
  };

  /* ── Reader surface: teachers, and any role offline ────────────────────── */
  if (!manages || !online) {
    return (
      <>
        <PageHeader
          title="Announcements"
          description={
            manages
              ? "Offline — showing published announcements from this device. Managing needs a connection."
              : "Published announcements for your institute."
          }
        />
        <PublishedReader db={db} online={online} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Announcements"
        description="Targeted broadcast — in-app for staff, SMS to guardians."
        actions={
          <Button onClick={openCompose}>
            <PlusIcon /> New announcement
          </Button>
        }
      />

      {listQuery.isError ? (
        <EmptyState
          icon={CloudOffIcon}
          title="Could not load announcements"
          description="Check your connection and try again."
          action={
            <Button variant="outline" onClick={() => void listQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : (
        <AnnouncementsTable
          rows={listQuery.data}
          canApprove={canApprove}
          canUpdate={canUpdate}
          canDelete={canDelete}
          actions={{
            onOpen: (row) => router.push(`/announcements/${row.id}`),
            onEdit: (row) => void openEdit(row),
            onSchedule: (row) => setScheduling(row),
            onPublishNow: (row) => void publishNow(row),
            onCancel: (row) => void cancelSchedule(row),
            onExpire: (row) => void expireEarly(row),
            onDelete: (row) => void deleteDraft(row),
          }}
        />
      )}

      <ComposeSheet
        open={composeOpen}
        onOpenChange={setComposeOpen}
        editing={editing}
        canApprove={canApprove}
        online={online}
        db={db}
        onSaved={refresh}
      />
      <ScheduleDialog
        open={scheduling !== null}
        onOpenChange={(open) => {
          if (!open) setScheduling(null);
        }}
        announcementId={scheduling?.id ?? null}
        title={scheduling?.title ?? ""}
        onScheduled={() => {
          setScheduling(null);
          refresh();
        }}
      />
    </>
  );
}
