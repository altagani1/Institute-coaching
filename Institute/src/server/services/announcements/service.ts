import "server-only";

import type { Prisma } from "@prisma/client";

import {
  CreateAnnouncementInputSchema,
  ScheduleAnnouncementInputSchema,
  UpdateDraftInputSchema,
  AnnouncementIdInputSchema,
  PreviewAudienceInputSchema,
  type AnnouncementIdInput,
  type AnnouncementStatusValue,
  type AudiencePreviewDto,
  type CreateAnnouncementInput,
  type PreviewAudienceInput,
  type ScheduleAnnouncementInput,
  type TargetInput,
  type UpdateDraftInput,
} from "@/features/announcements/schemas";
import { AppError, forbiddenError, notFoundError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { hasPermission, type Permission } from "@/lib/permissions";
import { withTenantTransaction, type TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";
import { serverHlc } from "@/server/services/academic/hlc";
import {
  resolveAudience,
  resolveAudienceStudentIds,
  type AudienceTarget,
} from "@/server/services/announcements/audience";
import { writeAudit } from "@/server/services/audit/write-audit";
import { emitEvent } from "@/server/services/notifications/outbox";
import {
  allocateRowVersions,
  syncCreateStamp,
  syncUpdateStamp,
} from "@/server/services/sync/stamp";

// Emit-time payload validation (outbox.ts contract): with the handlers
// barrel in this import graph a malformed publish payload aborts the
// transaction instead of dead-lettering at fan-out.
import "@/server/services/notifications/handlers";

/**
 * Announcements lifecycle service (08 §3.3) — ONLINE-ONLY writes behind the
 * module's Server Actions:
 *
 *   draft ──approve/schedule──▶ scheduled ──publisher job──▶ published
 *     │                             │
 *     └── publish now (approve) ────┴── cancel ──▶ cancelled
 *   published ──expires_at / expire-early──▶ expired
 *
 * `announcements`/`announcement_targets` are category R (pull-only): every
 * write allocates `row_version` + stamps `hlc` (stamp.ts contract) so
 * mirrors converge. Draft/scheduled rows never enter the pull stream (the
 * bucket predicate admits only published/expired — buckets.ts), which is
 * what makes replace-targets-on-draft-edit safe on a table without
 * tombstones: rows are hard-deleted only while provably unmirrored.
 *
 * Publishing emits ONE `announcements.announcement.published` outbox event
 * in the same transaction (09 §3, binding) — SMS/in-app fan-out is entirely
 * the notification engine's job from there.
 */

export const ANNOUNCEMENT_PUBLISHED_EVENT =
  "announcements.announcement.published";

/** Statuses visible to pull mirrors (buckets.ts predicate — keep in sync). */
export const MIRRORED_ANNOUNCEMENT_STATUSES = [
  "published",
  "expired",
] as const satisfies readonly AnnouncementStatusValue[];

function requireAnnouncementsPermission(
  ctx: TenantContext,
  permission: Permission,
): void {
  if (!hasPermission(ctx.role, permission)) {
    throw forbiddenError(
      `Your role does not include the '${permission}' permission.`,
    );
  }
}

interface AnnouncementRow {
  id: string;
  title: string;
  body: string;
  status: AnnouncementStatusValue;
  sendSms: boolean;
  publishAt: Date | null;
  expiresAt: Date | null;
}

async function loadAnnouncement(
  tx: TenantTransaction,
  announcementId: string,
): Promise<AnnouncementRow> {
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
    },
  });
  if (row === null) {
    throw notFoundError("ANN_NOT_FOUND", "Announcement not found.");
  }
  return row;
}

/** 08 §3.2: empty resolution at approval/publish time is an error. */
async function assertAudienceNonEmpty(
  tx: TenantTransaction,
  targets: readonly AudienceTarget[],
): Promise<void> {
  const audience = await resolveAudience(tx, targets);
  if (audience.studentCount === 0 && audience.teacherUserIds.length === 0) {
    throw new AppError(
      "ANN_AUDIENCE_EMPTY",
      "The selected audience matches no students or teachers.",
      422,
    );
  }
}

function targetRow(
  instituteId: string,
  announcementId: string,
  target: TargetInput,
  stamp: Record<string, unknown>,
): Prisma.AnnouncementTargetUncheckedCreateInput {
  return {
    id: newId(),
    instituteId,
    announcementId,
    targetType: target.targetType,
    classId: "classId" in target ? target.classId : null,
    sectionId: "sectionId" in target ? target.sectionId : null,
    batchId: "batchId" in target ? target.batchId : null,
    ...stamp,
  } as Prisma.AnnouncementTargetUncheckedCreateInput;
}

/**
 * Re-stamp target rows with fresh row_versions INSIDE the publishing
 * transaction: targets were created while the announcement was invisible to
 * the pull predicate, so their original cursor positions are already behind
 * every synced device — without this they would never reach a mirror.
 */
async function restampTargets(
  tx: TenantTransaction,
  ctx: TenantContext,
  announcementId: string,
): Promise<void> {
  const targets = await tx.announcementTarget.findMany({
    where: { announcementId },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  if (targets.length === 0) return;
  const rowVersions = await allocateRowVersions(
    tx,
    ctx.instituteId,
    targets.length,
  );
  for (const [index, target] of targets.entries()) {
    await tx.announcementTarget.updateMany({
      where: { id: target.id },
      data: syncUpdateStamp({
        rowVersion: rowVersions[index] ?? rowVersions[rowVersions.length - 1]!,
        hlc: serverHlc(),
        actor: ctx.userId,
      }),
    });
  }
}

/** The one emit site both the SA (publish now) and the job funnel through. */
export async function emitPublishedEvent(
  tx: TenantTransaction,
  instituteId: string,
  announcement: Pick<AnnouncementRow, "id" | "title" | "body" | "sendSms">,
): Promise<void> {
  await emitEvent(tx, instituteId, {
    eventType: ANNOUNCEMENT_PUBLISHED_EVENT,
    entityType: "announcement",
    entityId: announcement.id,
    payload: {
      announcementId: announcement.id,
      title: announcement.title,
      body: announcement.body,
      sendSms: announcement.sendSms,
    },
    dedupeKey: `announcements.published:${announcement.id}`,
  });
}

export interface AnnouncementResult {
  announcementId: string;
  status: AnnouncementStatusValue;
}

/* -------------------------------------------------------------------------- *
 * Compose (draft / schedule / publish-now — ADR-5 row 9 approval gate)
 * -------------------------------------------------------------------------- */

export async function createAnnouncement(
  ctx: TenantContext,
  input: CreateAnnouncementInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:create");
  const parsed = CreateAnnouncementInputSchema.parse(input);
  if (parsed.mode !== "draft") {
    // Scheduling/publishing IS the approval (08 §3.3): admin-only.
    requireAnnouncementsPermission(ctx, "announcements:approve");
  }
  if (parsed.mode === "schedule") {
    if (parsed.publishAt === undefined) {
      throw new AppError(
        "ANN_SCHEDULE_REQUIRED",
        "A schedule needs a publish time.",
        422,
      );
    }
    if (parsed.publishAt.getTime() <= Date.now()) {
      throw new AppError(
        "ANN_SCHEDULE_IN_PAST",
        "The publish time must be in the future — use publish now instead.",
        422,
      );
    }
  }
  const expiresAt = parsed.expiresAt ?? null;
  if (
    expiresAt !== null &&
    expiresAt.getTime() <=
      (parsed.mode === "schedule" ? parsed.publishAt!.getTime() : Date.now())
  ) {
    throw new AppError(
      "ANN_EXPIRY_BEFORE_PUBLISH",
      "The expiry must be after the publish time.",
      422,
    );
  }

  return withTenantTransaction(ctx, async (tx) => {
    if (parsed.mode !== "draft") {
      await assertAudienceNonEmpty(tx, parsed.targets);
    }

    const announcementId = newId();
    const now = new Date();
    const status: AnnouncementStatusValue =
      parsed.mode === "draft"
        ? "draft"
        : parsed.mode === "schedule"
          ? "scheduled"
          : "published";
    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      1 + parsed.targets.length,
    );

    await tx.announcement.create({
      data: {
        id: announcementId,
        instituteId: ctx.instituteId,
        title: parsed.title,
        body: parsed.body,
        status,
        sendSms: parsed.sendSms,
        publishAt:
          parsed.mode === "schedule"
            ? parsed.publishAt!
            : parsed.mode === "now"
              ? now
              : null,
        expiresAt,
        approvedBy: parsed.mode === "draft" ? null : ctx.userId,
        ...syncCreateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      } as Prisma.AnnouncementUncheckedCreateInput,
    });
    await tx.announcementTarget.createMany({
      data: parsed.targets.map((target, index) =>
        targetRow(
          ctx.instituteId,
          announcementId,
          target,
          syncCreateStamp({
            rowVersion: rowVersions[index + 1]!,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        ),
      ),
    });

    if (parsed.mode === "now") {
      await emitPublishedEvent(tx, ctx.instituteId, {
        id: announcementId,
        title: parsed.title,
        body: parsed.body,
        sendSms: parsed.sendSms,
      });
    }

    await writeAudit(tx, ctx, {
      action:
        parsed.mode === "now"
          ? "announcements.announcement.published"
          : parsed.mode === "schedule"
            ? "announcements.announcement.scheduled"
            : "announcements.announcement.drafted",
      entityType: "announcement",
      entityId: announcementId,
      after: {
        title: parsed.title,
        status,
        sendSms: parsed.sendSms,
        targets: parsed.targets.length,
        publishAt:
          parsed.mode === "schedule" ? parsed.publishAt!.toISOString() : null,
      },
    });
    return { announcementId, status };
  });
}

/* -------------------------------------------------------------------------- *
 * Draft edit + lifecycle transitions
 * -------------------------------------------------------------------------- */

export async function updateDraftAnnouncement(
  ctx: TenantContext,
  input: UpdateDraftInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:update");
  const parsed = UpdateDraftInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const announcement = await loadAnnouncement(tx, parsed.announcementId);
    if (announcement.status === "published" || announcement.status === "expired") {
      throw new AppError(
        "ANN_ALREADY_SENT",
        "A published announcement cannot be edited — send a new one.",
        409,
      );
    }
    if (announcement.status !== "draft") {
      throw new AppError(
        "ANN_NOT_DRAFT",
        "Only drafts can be edited. Cancel the schedule first.",
        409,
      );
    }

    const rowVersions = await allocateRowVersions(
      tx,
      ctx.instituteId,
      1 + parsed.targets.length,
    );
    await tx.announcement.updateMany({
      where: { id: parsed.announcementId },
      data: {
        title: parsed.title,
        body: parsed.body,
        sendSms: parsed.sendSms,
        expiresAt: parsed.expiresAt ?? null,
        ...syncUpdateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    // Replace-in-full: safe hard delete — drafts are excluded from the pull
    // predicate, so no mirror has ever seen these rows.
    await tx.announcementTarget.deleteMany({
      where: { announcementId: parsed.announcementId },
    });
    await tx.announcementTarget.createMany({
      data: parsed.targets.map((target, index) =>
        targetRow(
          ctx.instituteId,
          parsed.announcementId,
          target,
          syncCreateStamp({
            rowVersion: rowVersions[index + 1]!,
            hlc: serverHlc(),
            actor: ctx.userId,
          }),
        ),
      ),
    });
    await writeAudit(tx, ctx, {
      action: "announcements.announcement.updated",
      entityType: "announcement",
      entityId: parsed.announcementId,
      before: { title: announcement.title },
      after: {
        title: parsed.title,
        sendSms: parsed.sendSms,
        targets: parsed.targets.length,
      },
    });
    return { announcementId: parsed.announcementId, status: "draft" };
  });
}

export async function scheduleAnnouncement(
  ctx: TenantContext,
  input: ScheduleAnnouncementInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:approve");
  const parsed = ScheduleAnnouncementInputSchema.parse(input);
  if (parsed.publishAt.getTime() <= Date.now()) {
    throw new AppError(
      "ANN_SCHEDULE_IN_PAST",
      "The publish time must be in the future — use publish now instead.",
      422,
    );
  }
  const expiresAt = parsed.expiresAt ?? null;
  if (expiresAt !== null && expiresAt.getTime() <= parsed.publishAt.getTime()) {
    throw new AppError(
      "ANN_EXPIRY_BEFORE_PUBLISH",
      "The expiry must be after the publish time.",
      422,
    );
  }

  return withTenantTransaction(ctx, async (tx) => {
    const announcement = await loadAnnouncement(tx, parsed.announcementId);
    if (announcement.status !== "draft" && announcement.status !== "scheduled") {
      throw new AppError(
        "ANN_ALREADY_SENT",
        "Only drafts (or an existing schedule) can be scheduled.",
        409,
      );
    }
    const targets = await tx.announcementTarget.findMany({
      where: { announcementId: parsed.announcementId },
      select: { targetType: true, classId: true, sectionId: true, batchId: true },
    });
    await assertAudienceNonEmpty(tx, targets);

    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 1);
    await tx.announcement.updateMany({
      where: { id: parsed.announcementId },
      data: {
        status: "scheduled",
        publishAt: parsed.publishAt,
        expiresAt,
        approvedBy: ctx.userId,
        ...syncUpdateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "announcements.announcement.scheduled",
      entityType: "announcement",
      entityId: parsed.announcementId,
      after: {
        publishAt: parsed.publishAt.toISOString(),
        expiresAt: expiresAt?.toISOString() ?? null,
      },
    });
    return { announcementId: parsed.announcementId, status: "scheduled" };
  });
}

export async function publishAnnouncementNow(
  ctx: TenantContext,
  input: AnnouncementIdInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:approve");
  const parsed = AnnouncementIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const announcement = await loadAnnouncement(tx, parsed.announcementId);
    if (announcement.status !== "draft" && announcement.status !== "scheduled") {
      throw new AppError(
        "ANN_ALREADY_SENT",
        "This announcement has already been published.",
        409,
      );
    }
    const targets = await tx.announcementTarget.findMany({
      where: { announcementId: parsed.announcementId },
      select: { targetType: true, classId: true, sectionId: true, batchId: true },
    });
    await assertAudienceNonEmpty(tx, targets);

    const now = new Date();
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 1);
    // CAS claim — mirrors the publisher job's guard so an overlapping publisher
    // tick and a publish-now action can never double-publish (09 §5.2).
    const claimed = await tx.announcement.updateMany({
      where: {
        id: parsed.announcementId,
        status: { in: ["draft", "scheduled"] },
      },
      data: {
        status: "published",
        publishAt: now,
        approvedBy: ctx.userId,
        ...syncUpdateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    if (claimed.count === 0) {
      throw new AppError(
        "ANN_ALREADY_SENT",
        "This announcement has already been published.",
        409,
      );
    }
    await restampTargets(tx, ctx, parsed.announcementId);
    await emitPublishedEvent(tx, ctx.instituteId, {
      id: announcement.id,
      title: announcement.title,
      body: announcement.body,
      sendSms: announcement.sendSms,
    });
    await writeAudit(tx, ctx, {
      action: "announcements.announcement.published",
      entityType: "announcement",
      entityId: parsed.announcementId,
      after: { publishAt: now.toISOString(), sendSms: announcement.sendSms },
    });
    return { announcementId: parsed.announcementId, status: "published" };
  });
}

export async function cancelAnnouncement(
  ctx: TenantContext,
  input: AnnouncementIdInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:approve");
  const parsed = AnnouncementIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    await loadAnnouncement(tx, parsed.announcementId);
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 1);
    // Cancel is possible only while scheduled (08 §3.3): once the publisher
    // claims the row, already-enqueued SMS cannot be recalled.
    const cancelled = await tx.announcement.updateMany({
      where: { id: parsed.announcementId, status: "scheduled" },
      data: {
        status: "cancelled",
        ...syncUpdateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    if (cancelled.count === 0) {
      throw new AppError(
        "ANN_NOT_SCHEDULED",
        "Only a scheduled announcement can be cancelled — it may have just been published.",
        409,
      );
    }
    await writeAudit(tx, ctx, {
      action: "announcements.announcement.cancelled",
      entityType: "announcement",
      entityId: parsed.announcementId,
    });
    return { announcementId: parsed.announcementId, status: "cancelled" };
  });
}

export async function expireAnnouncement(
  ctx: TenantContext,
  input: AnnouncementIdInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:update");
  const parsed = AnnouncementIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    await loadAnnouncement(tx, parsed.announcementId);
    const now = new Date();
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 1);
    const expired = await tx.announcement.updateMany({
      where: { id: parsed.announcementId, status: "published" },
      data: {
        status: "expired",
        expiresAt: now,
        ...syncUpdateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    if (expired.count === 0) {
      throw new AppError(
        "ANN_NOT_PUBLISHED",
        "Only a published announcement can be expired early.",
        409,
      );
    }
    await writeAudit(tx, ctx, {
      action: "announcements.announcement.expired",
      entityType: "announcement",
      entityId: parsed.announcementId,
      after: { expiresAt: now.toISOString(), early: true },
    });
    return { announcementId: parsed.announcementId, status: "expired" };
  });
}

export async function deleteDraftAnnouncement(
  ctx: TenantContext,
  input: AnnouncementIdInput,
): Promise<AnnouncementResult> {
  requireAnnouncementsPermission(ctx, "announcements:delete");
  const parsed = AnnouncementIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const announcement = await loadAnnouncement(tx, parsed.announcementId);
    if (announcement.status !== "draft" && announcement.status !== "cancelled") {
      throw new AppError(
        "ANN_ALREADY_SENT",
        "Published announcements are records — expire them instead of deleting.",
        409,
      );
    }
    const rowVersions = await allocateRowVersions(tx, ctx.instituteId, 1);
    await tx.announcement.updateMany({
      where: { id: parsed.announcementId },
      data: {
        deletedAt: new Date(),
        ...syncUpdateStamp({
          rowVersion: rowVersions[0]!,
          hlc: serverHlc(),
          actor: ctx.userId,
        }),
      },
    });
    await writeAudit(tx, ctx, {
      action: "announcements.announcement.deleted",
      entityType: "announcement",
      entityId: parsed.announcementId,
      before: { title: announcement.title, status: announcement.status },
    });
    return { announcementId: parsed.announcementId, status: announcement.status };
  });
}

/* -------------------------------------------------------------------------- *
 * Audience preview (08 §3.3 `previewAudience`) + read tracking (08 §3.3)
 * -------------------------------------------------------------------------- */

export async function previewAnnouncementAudience(
  ctx: TenantContext,
  input: PreviewAudienceInput,
): Promise<AudiencePreviewDto> {
  requireAnnouncementsPermission(ctx, "announcements:create");
  const parsed = PreviewAudienceInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const audience = await resolveAudience(tx, parsed.targets);
    const sampleIds = (
      await resolveAudienceStudentIds(tx, parsed.targets)
    ).slice(0, 5);
    const samples =
      sampleIds.length === 0
        ? []
        : await tx.student.findMany({
            where: { id: { in: sampleIds } },
            select: { fullName: true },
            orderBy: { fullName: "asc" },
          });
    return {
      parents: audience.guardians.length,
      students: audience.studentCount,
      teachers: audience.teacherUserIds.length,
      sampleStudents: samples.map((s) => s.fullName),
    };
  });
}

/**
 * Fire-and-forget read receipt: PK `(announcement_id, user_id)` +
 * `skipDuplicates` make re-views free; only published announcements count.
 */
export async function markAnnouncementRead(
  ctx: TenantContext,
  input: AnnouncementIdInput,
): Promise<{ recorded: boolean }> {
  requireAnnouncementsPermission(ctx, "announcements:read");
  const parsed = AnnouncementIdInputSchema.parse(input);

  return withTenantTransaction(ctx, async (tx) => {
    const announcement = await tx.announcement.findFirst({
      where: {
        id: parsed.announcementId,
        deletedAt: null,
        status: { in: ["published", "expired"] },
      },
      select: { id: true },
    });
    if (announcement === null) return { recorded: false };
    const created = await tx.announcementRead.createMany({
      data: [
        {
          instituteId: ctx.instituteId,
          announcementId: parsed.announcementId,
          userId: ctx.userId,
        },
      ],
      skipDuplicates: true,
    });
    return { recorded: created.count > 0 };
  });
}
