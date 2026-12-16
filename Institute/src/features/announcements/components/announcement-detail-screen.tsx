"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudOffIcon, SendIcon, TimerOffIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { DetailShell, InfoGrid, StatusBadge } from "@/components/detail-page";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPKR, paisaFromJSON } from "@/lib/money";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { usePermission } from "@/hooks/use-permission";

import {
  expireAnnouncementAction,
  getAnnouncementDetailAction,
  markAnnouncementReadAction,
  publishAnnouncementNowAction,
} from "../actions";
import {
  ANNOUNCEMENT_STATUS_LABEL,
  type ChannelDeliveryStatsDto,
} from "../schemas";
import { announcementKeys } from "./announcements-screen";
import { ANNOUNCEMENT_STATUS_CLASS, formatInstant } from "./format";

/**
 * /announcements/[announcementId] (08 §3.3 detail): content + audience, then
 * per-channel delivery stats from 09's `notifications`/`notification_deliveries`
 * snapshots and the read list. Parent reach is DELIVERY data (labelled
 * "delivered", never "read" — provider receipts, not real reads); the read
 * rate covers user audiences (teachers) only.
 */

const CHANNEL_LABEL: Record<ChannelDeliveryStatsDto["channel"], string> = {
  in_app: "In-app",
  sms: "SMS",
  push: "Push",
};

export function AnnouncementDetailScreen({
  announcementId,
}: {
  announcementId: string;
}) {
  const online = useOnlineStatus();
  const router = useRouter();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const canApprove = usePermission("announcements:approve");
  const canUpdate = usePermission("announcements:update");

  const detailQuery = useQuery({
    queryKey: announcementKeys.detail(announcementId),
    queryFn: async () => {
      const result = await getAnnouncementDetailAction({ announcementId });
      if (!result.ok) {
        throw Object.assign(new Error(result.error.error.message), {
          code: result.error.error.code,
        });
      }
      return result.data;
    },
    enabled: online,
  });
  const detail = detailQuery.data;

  // Own read receipt (fire-and-forget) — viewing the detail counts as read.
  React.useEffect(() => {
    if (online && detail?.status === "published") {
      void markAnnouncementReadAction({ announcementId }).catch(() => undefined);
    }
  }, [online, announcementId, detail?.status]);

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: announcementKeys.all });
  };

  if (!online) {
    return (
      <EmptyState
        icon={CloudOffIcon}
        title="Announcement details need a connection"
        description="Delivery statistics live on the server. Published announcements are readable offline from the list."
      />
    );
  }
  if (detailQuery.isPending) return <PageSkeleton />;
  if (detailQuery.isError || detail === undefined) {
    return (
      <EmptyState
        icon={CloudOffIcon}
        title="Could not load the announcement"
        description="It may have been deleted, or the connection dropped."
        action={
          <Button variant="outline" onClick={() => router.push("/announcements")}>
            Back to announcements
          </Button>
        }
      />
    );
  }

  const publishNow = async (): Promise<void> => {
    const confirmed = await confirm({
      title: `Publish '${detail.title}' now?`,
      description: detail.sendSms
        ? "Guardian SMS fan-out starts immediately and cannot be recalled."
        : "It becomes visible to its audience immediately.",
      confirmLabel: "Publish",
    });
    if (!confirmed) return;
    const result = await publishAnnouncementNowAction({ announcementId });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Announcement published — fan-out started.");
    refresh();
  };

  const expireEarly = async (): Promise<void> => {
    const confirmed = await confirm({
      title: `Expire '${detail.title}' early?`,
      description:
        "Readers stop seeing it immediately. Already-sent SMS cannot be recalled.",
      confirmLabel: "Expire",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await expireAnnouncementAction({ announcementId });
    if (!result.ok) {
      toast.error(result.error.error.message);
      return;
    }
    toast.success("Announcement expired.");
    refresh();
  };

  const smsStats = detail.stats.find((s) => s.channel === "sms");

  return (
    <DetailShell
      title={detail.title}
      subtitle={detail.audienceSummary}
      backHref="/announcements"
      status={
        <StatusBadge
          status={detail.status}
          label={ANNOUNCEMENT_STATUS_LABEL[detail.status]}
          className={ANNOUNCEMENT_STATUS_CLASS[detail.status]}
        />
      }
      actions={
        <div className="flex gap-2">
          {(detail.status === "draft" || detail.status === "scheduled") &&
          canApprove ? (
            <Button size="sm" onClick={() => void publishNow()}>
              <SendIcon /> Publish now
            </Button>
          ) : null}
          {detail.status === "published" && canUpdate ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void expireEarly()}
            >
              <TimerOffIcon /> Expire early
            </Button>
          ) : null}
        </div>
      }
      tabs={[
        {
          value: "overview",
          label: "Overview",
          content: (
            <div className="flex flex-col gap-6">
              <p className="text-sm whitespace-pre-wrap rounded-md border bg-muted/30 p-4">
                {detail.body}
              </p>
              <InfoGrid
                columns={3}
                items={[
                  {
                    label: "Audience",
                    value: (
                      <span className="flex flex-wrap gap-1">
                        {detail.targets.map((target) => (
                          <Badge key={target.label} variant="outline">
                            {target.label}
                          </Badge>
                        ))}
                      </span>
                    ),
                  },
                  {
                    label: "Channels",
                    value: detail.sendSms ? "In-app + SMS" : "In-app",
                  },
                  { label: "Published", value: formatInstant(detail.publishAt) },
                  { label: "Expires", value: formatInstant(detail.expiresAt) },
                  { label: "Created by", value: detail.createdByName },
                  { label: "Approved by", value: detail.approvedByName },
                ]}
              />
            </div>
          ),
        },
        {
          value: "delivery",
          label: "Delivery",
          content: (
            <div className="flex flex-col gap-6">
              {detail.stats.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No fan-out yet — delivery statistics appear once the
                  announcement is published.
                </p>
              ) : (
                <div className="rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead>Channel</TableHead>
                        <TableHead className="text-right">Recipients</TableHead>
                        <TableHead className="text-right">Sent</TableHead>
                        <TableHead className="text-right">Delivered</TableHead>
                        <TableHead className="text-right">Failed</TableHead>
                        <TableHead className="text-right">Skipped</TableHead>
                        <TableHead className="text-right">Queued</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.stats.map((row) => (
                        <TableRow key={row.channel}>
                          <TableCell className="font-medium">
                            {CHANNEL_LABEL[row.channel]}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {row.total}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {row.sent}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {row.delivered}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {row.failed}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {row.skipped}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {row.queued}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}

              <InfoGrid
                columns={3}
                items={[
                  {
                    label: "Read rate (staff)",
                    value:
                      detail.readRate === null
                        ? null
                        : `${Math.round(detail.readRate * 100)}% (${detail.readCount} of ${detail.inAppReach ?? 0})`,
                  },
                  {
                    label: "SMS segments",
                    value:
                      smsStats === undefined || detail.smsSegments === null
                        ? null
                        : String(detail.smsSegments),
                  },
                  {
                    label: "SMS cost",
                    value:
                      detail.smsCostPaisa === null
                        ? null
                        : formatPKR(paisaFromJSON(detail.smsCostPaisa)),
                  },
                ]}
              />

              <div>
                <h3 className="mb-2 text-sm font-medium">
                  Read by ({detail.readCount})
                </h3>
                {detail.reads.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No read receipts yet. Parent reach is measured by SMS
                    delivery, never shown as “read”.
                  </p>
                ) : (
                  <div className="rounded-md border">
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>User</TableHead>
                          <TableHead>Role</TableHead>
                          <TableHead>Read at</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.reads.map((read) => (
                          <TableRow key={read.userId}>
                            <TableCell className="font-medium">
                              {read.fullName}
                            </TableCell>
                            <TableCell className="capitalize">
                              {read.role}
                            </TableCell>
                            <TableCell className="text-muted-foreground">
                              {formatInstant(read.readAt)}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>
            </div>
          ),
        },
      ]}
    />
  );
}
