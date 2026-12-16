"use server";

import { updateTag } from "next/cache";
import { after } from "next/server";

import { cacheTagFor } from "@/lib/cache-tags";
import { toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";
import { buildTenantContext } from "@/server/dal/context";
import {
  getAnnouncementDetail,
  listAnnouncements,
} from "@/server/services/announcements/read";
import {
  cancelAnnouncement,
  createAnnouncement,
  deleteDraftAnnouncement,
  expireAnnouncement,
  markAnnouncementRead,
  previewAnnouncementAudience,
  publishAnnouncementNow,
  scheduleAnnouncement,
  updateDraftAnnouncement,
  type AnnouncementResult,
} from "@/server/services/announcements/service";
import { drainOutbox } from "@/server/services/notifications/dispatcher";

import type {
  AnnouncementDetailDto,
  AnnouncementIdInput,
  AnnouncementListItemDto,
  AudiencePreviewDto,
  CreateAnnouncementInput,
  PreviewAudienceInput,
  ScheduleAnnouncementInput,
  UpdateDraftInput,
} from "./schemas";

/**
 * Announcements Server Actions (08 §3.3) — ONLINE-ONLY intents per 03 §10.2
 * / sync spec §10: composing, approving, publishing and expiring never ride
 * the offline outbox (an announcement blast is not something to replay three
 * days late); reading mirrored announcements offline is the hooks' job.
 *
 * Every mutation invalidates `announcements:{iid}` (03 §4.1 grammar) with
 * `updateTag` — read-your-own-writes for the list SA reads AND the
 * dashboard's cached "recent announcements" widget (07 §6.3 #11). Publish
 * paths additionally schedule the 09 §3 `after()` fast-path drain so the
 * guardian SMS / teacher in-app fan-out starts seconds after commit instead
 * of waiting for the minutely cron sweep.
 */

type Ctx = Awaited<ReturnType<typeof buildTenantContext>>;

async function run<T>(
  fn: (ctx: Ctx) => Promise<T>,
  invalidate?: (instituteId: string) => void,
): Promise<ActionResult<T>> {
  let requestId = "action";
  try {
    const ctx = await buildTenantContext();
    requestId = ctx.requestId;
    const data = await fn(ctx);
    invalidate?.(ctx.instituteId);
    return ok(data);
  } catch (error) {
    return fail(toEnvelope(error, requestId));
  }
}

const invalidateAnnouncements = (instituteId: string): void => {
  updateTag(cacheTagFor("announcements", instituteId));
};

/** Invalidate + kick the outbox drain (publish fan-out fast path). */
const invalidateAndDrain = (instituteId: string): void => {
  invalidateAnnouncements(instituteId);
  after(() => drainOutbox({ instituteId, requestId: "ann-publish" }));
};

/* ─── Compose + lifecycle ─────────────────────────────────────────────────── */

export async function createAnnouncementAction(
  input: CreateAnnouncementInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run(
    (ctx) => createAnnouncement(ctx, input),
    input.mode === "now" ? invalidateAndDrain : invalidateAnnouncements,
  );
}

export async function updateAnnouncementDraftAction(
  input: UpdateDraftInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run((ctx) => updateDraftAnnouncement(ctx, input), invalidateAnnouncements);
}

export async function scheduleAnnouncementAction(
  input: ScheduleAnnouncementInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run((ctx) => scheduleAnnouncement(ctx, input), invalidateAnnouncements);
}

export async function publishAnnouncementNowAction(
  input: AnnouncementIdInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run((ctx) => publishAnnouncementNow(ctx, input), invalidateAndDrain);
}

export async function cancelAnnouncementAction(
  input: AnnouncementIdInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run((ctx) => cancelAnnouncement(ctx, input), invalidateAnnouncements);
}

export async function expireAnnouncementAction(
  input: AnnouncementIdInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run((ctx) => expireAnnouncement(ctx, input), invalidateAnnouncements);
}

export async function deleteAnnouncementDraftAction(
  input: AnnouncementIdInput,
): Promise<ActionResult<AnnouncementResult>> {
  return run((ctx) => deleteDraftAnnouncement(ctx, input), invalidateAnnouncements);
}

/* ─── Audience preview (08 §3.3 `previewAudience`) ────────────────────────── */

export async function previewAudienceAction(
  input: PreviewAudienceInput,
): Promise<ActionResult<AudiencePreviewDto>> {
  return run((ctx) => previewAnnouncementAudience(ctx, input));
}

/* ─── Reads (React Query over SAs — notification stats are category O) ───── */

export async function listAnnouncementsAction(): Promise<
  ActionResult<AnnouncementListItemDto[]>
> {
  return run((ctx) => listAnnouncements(ctx));
}

export async function getAnnouncementDetailAction(
  input: AnnouncementIdInput,
): Promise<ActionResult<AnnouncementDetailDto>> {
  return run((ctx) => getAnnouncementDetail(ctx, input.announcementId));
}

/* ─── Read tracking (fire-and-forget upsert; 08 §3.3) ─────────────────────── */

export async function markAnnouncementReadAction(
  input: AnnouncementIdInput,
): Promise<ActionResult<{ recorded: boolean }>> {
  // No tag invalidation: read receipts feed the admin detail (uncached SA
  // read), never a cached scope.
  return run((ctx) => markAnnouncementRead(ctx, input));
}
