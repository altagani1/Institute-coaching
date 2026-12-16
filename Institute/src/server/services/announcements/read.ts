import "server-only";

import {
  summarizeTargets,
  targetLabel,
  type AnnouncementDetailDto,
  type AnnouncementListItemDto,
  type AnnouncementReadEntryDto,
  type AnnouncementTargetDto,
  type ChannelDeliveryStatsDto,
  type TargetInput,
  type TargetLabelLookup,
} from "@/features/announcements/schemas";
import { forbiddenError, notFoundError } from "@/lib/errors";
import { hasPermission } from "@/lib/permissions";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { ANNOUNCEMENT_PUBLISHED_EVENT } from "@/server/services/announcements/service";

/**
 * Announcements read side (08 §3.3) — management list + row detail. Reach,
 * per-channel delivery stats and cost come from 09's `notifications` rows
 * joined through the announcement's published outbox event (there is
 * deliberately NO recipients table here — the notification snapshot IS the
 * frozen record of who was contacted). Read tracking (`announcement_reads`)
 * feeds the read-% shown to admins; parent "reads" are delivery receipts,
 * labelled "delivered", never "read".
 *
 * Deliberately uncached: admin ops data with live delivery counters — a
 * `'use cache'` scope would only serve stale counts (06 §2.2 applies to the
 * dashboard widget, which has its own cached query + `announcements:{iid}`
 * tag).
 */

interface TargetRow {
  targetType: string;
  classId: string | null;
  sectionId: string | null;
  batchId: string | null;
}

function toTargetInput(row: TargetRow): TargetInput {
  switch (row.targetType) {
    case "class":
      return { targetType: "class", classId: row.classId ?? "" };
    case "section":
      return {
        targetType: "section",
        classId: row.classId ?? "",
        sectionId: row.sectionId ?? "",
      };
    case "batch":
      return { targetType: "batch", batchId: row.batchId ?? "" };
    case "teachers":
      return { targetType: "teachers" };
    case "parents":
      return { targetType: "parents" };
    default:
      return { targetType: "all_students" };
  }
}

async function labelLookupFor(
  tx: TenantTransaction,
  targets: readonly TargetRow[],
): Promise<TargetLabelLookup> {
  const classIds = [
    ...new Set(targets.map((t) => t.classId).filter((v): v is string => v !== null)),
  ];
  const sectionIds = [
    ...new Set(targets.map((t) => t.sectionId).filter((v): v is string => v !== null)),
  ];
  const batchIds = [
    ...new Set(targets.map((t) => t.batchId).filter((v): v is string => v !== null)),
  ];
  const [classes, sections, batches] = await Promise.all([
    classIds.length === 0
      ? []
      : tx.class.findMany({
          where: { id: { in: classIds } },
          select: { id: true, name: true },
        }),
    sectionIds.length === 0
      ? []
      : tx.section.findMany({
          where: { id: { in: sectionIds } },
          select: { id: true, name: true },
        }),
    batchIds.length === 0
      ? []
      : tx.batch.findMany({
          where: { id: { in: batchIds } },
          select: { id: true, name: true },
        }),
  ]);
  return {
    classNames: new Map(classes.map((c) => [c.id, c.name])),
    sectionNames: new Map(sections.map((s) => [s.id, s.name])),
    batchNames: new Map(batches.map((b) => [b.id, b.name])),
  };
}

function toTargetDto(row: TargetRow, lookup: TargetLabelLookup): AnnouncementTargetDto {
  const input = toTargetInput(row);
  return {
    targetType: input.targetType,
    classId: row.classId,
    sectionId: row.sectionId,
    batchId: row.batchId,
    label: targetLabel(input, lookup),
  };
}

interface ChannelTally {
  total: number;
  sent: number;
  delivered: number;
  failed: number;
  skipped: number;
  queued: number;
}

const emptyTally = (): ChannelTally => ({
  total: 0,
  sent: 0,
  delivered: 0,
  failed: 0,
  skipped: 0,
  queued: 0,
});

function tallyStatus(tally: ChannelTally, status: string, count: number): void {
  tally.total += count;
  if (status === "sent") tally.sent += count;
  else if (status === "delivered") tally.delivered += count;
  else if (status === "failed" || status === "dead") tally.failed += count;
  else if (status === "skipped") tally.skipped += count;
  else tally.queued += count; // queued | sending
}

/* -------------------------------------------------------------------------- *
 * List
 * -------------------------------------------------------------------------- */

export async function listAnnouncements(
  ctx: TenantContext,
): Promise<AnnouncementListItemDto[]> {
  if (!hasPermission(ctx.role, "announcements:read")) throw forbiddenError();

  return withTenantTransaction(ctx, async (tx) => {
    const rows = await tx.announcement.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        title: true,
        status: true,
        sendSms: true,
        publishAt: true,
        expiresAt: true,
        createdAt: true,
        targets: {
          select: {
            targetType: true,
            classId: true,
            sectionId: true,
            batchId: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    const ids = rows.map((row) => row.id);
    const lookup = await labelLookupFor(
      tx,
      rows.flatMap((row) => row.targets),
    );

    // Reach: notifications rows per (event → announcement, channel).
    const events =
      ids.length === 0
        ? []
        : await tx.outboxEvent.findMany({
            where: {
              eventType: ANNOUNCEMENT_PUBLISHED_EVENT,
              entityId: { in: ids },
            },
            select: { id: true, entityId: true },
          });
    const announcementByEvent = new Map(events.map((e) => [e.id, e.entityId]));
    const grouped =
      events.length === 0
        ? []
        : await tx.notification.groupBy({
            by: ["eventId", "channel", "status"],
            where: { eventId: { in: events.map((e) => e.id) } },
            _count: { _all: true },
          });
    const reach = new Map<string, { sms: number; inApp: number }>();
    for (const group of grouped) {
      if (group.eventId === null || group.status === "skipped") continue;
      const announcementId = announcementByEvent.get(group.eventId);
      if (announcementId === undefined) continue;
      const entry = reach.get(announcementId) ?? { sms: 0, inApp: 0 };
      if (group.channel === "sms") entry.sms += group._count._all;
      else if (group.channel === "in_app") entry.inApp += group._count._all;
      reach.set(announcementId, entry);
    }

    const readCounts =
      ids.length === 0
        ? []
        : await tx.announcementRead.groupBy({
            by: ["announcementId"],
            where: { announcementId: { in: ids } },
            _count: { _all: true },
          });
    const reads = new Map(
      readCounts.map((r) => [r.announcementId, r._count._all]),
    );

    return rows.map((row) => {
      const published = row.status === "published" || row.status === "expired";
      const rowReach = reach.get(row.id);
      return {
        id: row.id,
        title: row.title,
        status: row.status,
        sendSms: row.sendSms,
        publishAt: row.publishAt?.toISOString() ?? null,
        expiresAt: row.expiresAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        targets: row.targets.map((t) => toTargetDto(t, lookup)),
        audienceSummary: summarizeTargets(
          row.targets.map(toTargetInput),
          lookup,
        ),
        smsReach: published ? (rowReach?.sms ?? 0) : null,
        inAppReach: published ? (rowReach?.inApp ?? 0) : null,
        readCount: reads.get(row.id) ?? 0,
      };
    });
  });
}

/* -------------------------------------------------------------------------- *
 * Detail (per-channel delivery stats + read list)
 * -------------------------------------------------------------------------- */

export async function getAnnouncementDetail(
  ctx: TenantContext,
  announcementId: string,
): Promise<AnnouncementDetailDto> {
  if (!hasPermission(ctx.role, "announcements:read")) throw forbiddenError();

  return withTenantTransaction(ctx, async (tx) => {
    const row = await tx.announcement.findFirst({
      where: { id: announcementId, deletedAt: null },
      select: {
        id: true,
        title: true,
        body: true,
        status: true,
        sendSms: true,
        publishAt: true,
        expiresAt: true,
        createdAt: true,
        approvedBy: true,
        createdBy: true,
        targets: {
          select: {
            targetType: true,
            classId: true,
            sectionId: true,
            batchId: true,
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (row === null) {
      throw notFoundError("ANN_NOT_FOUND", "Announcement not found.");
    }
    const lookup = await labelLookupFor(tx, row.targets);

    const userIds = [row.approvedBy, row.createdBy].filter(
      (v): v is string => v !== null,
    );
    const users =
      userIds.length === 0
        ? []
        : await tx.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, fullName: true },
          });
    const userNames = new Map(users.map((u) => [u.id, u.fullName]));

    const event = await tx.outboxEvent.findFirst({
      where: { eventType: ANNOUNCEMENT_PUBLISHED_EVENT, entityId: row.id },
      select: { id: true },
    });

    const stats: ChannelDeliveryStatsDto[] = [];
    let smsSegments: number | null = null;
    let smsCostPaisa: string | null = null;
    let inAppReach = 0;
    let smsReach = 0;
    if (event !== null) {
      const grouped = await tx.notification.groupBy({
        by: ["channel", "status"],
        where: { eventId: event.id },
        _count: { _all: true },
      });
      const byChannel = new Map<string, ChannelTally>();
      for (const group of grouped) {
        const tally = byChannel.get(group.channel) ?? emptyTally();
        tallyStatus(tally, group.status, group._count._all);
        byChannel.set(group.channel, tally);
      }
      for (const channel of ["in_app", "sms", "push"] as const) {
        const tally = byChannel.get(channel);
        if (tally === undefined) continue;
        stats.push({ channel, ...tally });
        if (channel === "in_app") inAppReach = tally.total - tally.skipped;
        if (channel === "sms") smsReach = tally.total - tally.skipped;
      }
      const smsAggregate = await tx.notification.aggregate({
        where: { eventId: event.id, channel: "sms" },
        _sum: { smsSegments: true, costPaisa: true },
      });
      smsSegments = smsAggregate._sum.smsSegments;
      smsCostPaisa = smsAggregate._sum.costPaisa?.toString() ?? null;
    }

    const [readCount, readRows] = await Promise.all([
      tx.announcementRead.count({ where: { announcementId: row.id } }),
      tx.announcementRead.findMany({
        where: { announcementId: row.id },
        select: {
          userId: true,
          readAt: true,
          user: { select: { fullName: true, role: true } },
        },
        orderBy: { readAt: "desc" },
        take: 100,
      }),
    ]);
    const reads: AnnouncementReadEntryDto[] = readRows.map((read) => ({
      userId: read.userId,
      fullName: read.user.fullName,
      role: read.user.role,
      readAt: read.readAt.toISOString(),
    }));

    const published = row.status === "published" || row.status === "expired";
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      status: row.status,
      sendSms: row.sendSms,
      publishAt: row.publishAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      targets: row.targets.map((t) => toTargetDto(t, lookup)),
      audienceSummary: summarizeTargets(row.targets.map(toTargetInput), lookup),
      smsReach: published ? smsReach : null,
      inAppReach: published ? inAppReach : null,
      readCount,
      approvedByName:
        row.approvedBy === null
          ? null
          : (userNames.get(row.approvedBy) ?? null),
      createdByName:
        row.createdBy === null ? null : (userNames.get(row.createdBy) ?? null),
      stats,
      reads,
      readRate:
        published && inAppReach > 0
          ? Math.min(1, readCount / inAppReach)
          : null,
      smsSegments,
      smsCostPaisa,
    };
  });
}
