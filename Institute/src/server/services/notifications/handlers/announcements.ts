import { z } from "zod";

import { resolveAudience } from "@/server/services/announcements/audience";
import {
  registerEventHandler,
  type EventRecipient,
} from "@/server/services/notifications/registry";

/**
 * Announcements-module event contribution (09 §3.1 row
 * `announcements.announcement.published`; 08 §3.3): the publisher (job or
 * publish-now Server Action) emits ONE event per announcement
 * (`dedupeKey: announcements.published:<announcementId>`); THIS handler owns
 * the frozen fan-out — parents → guardian-phone SMS (deduped by phone, LOG
 * driver in dev), teachers → in-app + push. Audience resolution happens at
 * fan-out time against current targets/enrollment (a student admitted
 * between schedule and publish is included; 09 §3.1).
 */

export const AnnouncementPublishedPayload = z.object({
  announcementId: z.uuid(),
  /** Content snapshot: the rendered notification must match what was sent. */
  title: z.string().min(1),
  body: z.string().min(1),
  /** The composer's SMS toggle — off = in-app/mirror visibility only. */
  sendSms: z.boolean(),
});
export type AnnouncementPublishedPayloadT = z.infer<
  typeof AnnouncementPublishedPayload
>;

registerEventHandler("announcements.announcement.published", {
  payload: AnnouncementPublishedPayload,
  channels: ["in_app", "push", "sms"],
  templateKey: "announcements.published",
  category: "announcements",

  // Send-time re-check (09 §5.2): an announcement cancelled, deleted or
  // already past its expiry between emit and fan-out sends nothing —
  // first-class 'skipped/expired' rows, never a silent drop.
  async suppressIf(tx, _instituteId, payload) {
    const announcement = await tx.announcement.findFirst({
      where: { id: payload.announcementId },
      select: { status: true, expiresAt: true, deletedAt: true },
    });
    if (
      announcement === null ||
      announcement.deletedAt !== null ||
      announcement.status !== "published" ||
      (announcement.expiresAt !== null && announcement.expiresAt <= new Date())
    ) {
      return "expired";
    }
    return null;
  },

  async resolveRecipients(tx, _instituteId, payload) {
    const targets = await tx.announcementTarget.findMany({
      where: { announcementId: payload.announcementId },
      select: {
        targetType: true,
        classId: true,
        sectionId: true,
        batchId: true,
      },
      orderBy: { createdAt: "asc" },
    });
    const audience = await resolveAudience(tx, targets);

    const recipients: EventRecipient[] = audience.teacherUserIds.map(
      (userId) => ({ userId, channels: ["in_app", "push"] as const }),
    );
    if (payload.sendSms) {
      for (const guardian of audience.guardians) {
        recipients.push({
          guardianId: guardian.guardianId,
          guardianPhone: guardian.phoneE164,
          channels: ["sms"] as const,
          // One physical SMS per phone per announcement, even when several
          // sibling guardian rows share the number (08 §3.2 dedupe).
          dedupeScope: `p:${guardian.phoneHash}:ann:${payload.announcementId}`,
        });
      }
    }
    return recipients;
  },

  buildContent(payload) {
    return {
      title: payload.title,
      body: payload.body,
      // SMS carries "title: body" in one message; segments are counted and
      // costed at delivery (09 §4.3 — the composer previews the estimate).
      smsText: `{{title}}: {{body}}`,
      params: { title: payload.title, body: payload.body },
      data: {
        url: `/announcements/${payload.announcementId}`,
        announcementId: payload.announcementId,
      },
    };
  },
});
