import { z } from "zod";

/**
 * Announcements-module contract (08 §3) — Zod shapes shared by the compose
 * UI, the Server Actions and the server service (ADR-9 "one schema, two
 * parses"), plus the read DTOs the screens render against.
 */

/* -------------------------------------------------------------------------- *
 * Targets (announcement_targets — symbolic, never materialized; 02 §8)
 * -------------------------------------------------------------------------- */

export const ANNOUNCEMENT_TARGET_TYPES = [
  "all_students",
  "class",
  "section",
  "batch",
  "teachers",
  "parents",
] as const;
export type AnnouncementTargetTypeValue =
  (typeof ANNOUNCEMENT_TARGET_TYPES)[number];

/** Mirrors `chk_announcement_targets_scope`: scope ids exactly as required. */
export const TargetInputSchema = z.discriminatedUnion("targetType", [
  z.object({ targetType: z.literal("all_students") }),
  z.object({ targetType: z.literal("teachers") }),
  z.object({ targetType: z.literal("parents") }),
  z.object({ targetType: z.literal("class"), classId: z.uuid() }),
  z.object({
    targetType: z.literal("section"),
    classId: z.uuid(),
    sectionId: z.uuid(),
  }),
  z.object({ targetType: z.literal("batch"), batchId: z.uuid() }),
]);
export type TargetInput = z.infer<typeof TargetInputSchema>;

/** Stable identity for a symbolic target (client dedupe of picked chips). */
export function targetKey(target: TargetInput): string {
  switch (target.targetType) {
    case "class":
      return `class:${target.classId}`;
    case "section":
      return `section:${target.classId}:${target.sectionId}`;
    case "batch":
      return `batch:${target.batchId}`;
    default:
      return target.targetType;
  }
}

/** Name lookups for scope ids (server join or Dexie mirror maps). */
export interface TargetLabelLookup {
  classNames: ReadonlyMap<string, string>;
  sectionNames: ReadonlyMap<string, string>;
  batchNames: ReadonlyMap<string, string>;
}

/** Human label for one target ("Class 9th — Sec A", "Teachers", …). */
export function targetLabel(
  target: TargetInput,
  lookup: TargetLabelLookup,
): string {
  switch (target.targetType) {
    case "all_students":
      return "All students";
    case "teachers":
      return "Teachers";
    case "parents":
      return "Parents";
    case "class":
      return `Class ${lookup.classNames.get(target.classId) ?? "?"}`;
    case "section":
      return `Class ${lookup.classNames.get(target.classId) ?? "?"} — Sec ${
        lookup.sectionNames.get(target.sectionId) ?? "?"
      }`;
    case "batch":
      return `Batch ${lookup.batchNames.get(target.batchId) ?? "?"}`;
  }
}

/** " · "-joined audience summary for list rows. */
export function summarizeTargets(
  targets: readonly TargetInput[],
  lookup: TargetLabelLookup,
): string {
  if (targets.length === 0) return "—";
  return targets.map((target) => targetLabel(target, lookup)).join(" · ");
}

/* -------------------------------------------------------------------------- *
 * Compose / lifecycle inputs (Server Actions — online-only, 03 §10.2)
 * -------------------------------------------------------------------------- */

const TitleSchema = z.string().trim().min(1, "Title is required").max(200);
const BodySchema = z.string().trim().min(1, "Body is required").max(2000);

const TargetsSchema = z
  .array(TargetInputSchema)
  .min(1, "Pick at least one audience")
  .max(20)
  .refine(
    (targets) => new Set(targets.map(targetKey)).size === targets.length,
    "Duplicate audience target",
  );

/**
 * `datetime-local` form value ("YYYY-MM-DDTHH:mm", browser-local wall time).
 * Parsed to a `Date` at the action boundary.
 */
export const LOCAL_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export const announcementFormSchema = z
  .object({
    title: TitleSchema,
    body: BodySchema,
    sendSms: z.boolean(),
    targets: TargetsSchema,
    /** Draft (ADR-5 A: only admin may leave draft mode). */
    publishMode: z.enum(["draft", "now", "schedule"]),
    publishAtLocal: z.string(),
    expiresAtLocal: z.string(),
  })
  .superRefine((values, ctx) => {
    const { publishMode, publishAtLocal, expiresAtLocal } = values;
    if (publishMode === "schedule") {
      if (!LOCAL_DATETIME_PATTERN.test(publishAtLocal)) {
        ctx.addIssue({
          code: "custom",
          message: "Pick a schedule time",
          path: ["publishAtLocal"],
        });
      } else if (new Date(publishAtLocal).getTime() <= Date.now()) {
        ctx.addIssue({
          code: "custom",
          message: "Schedule time must be in the future",
          path: ["publishAtLocal"],
        });
      }
    }
    if (expiresAtLocal !== "" && !LOCAL_DATETIME_PATTERN.test(expiresAtLocal)) {
      ctx.addIssue({
        code: "custom",
        message: "Invalid expiry time",
        path: ["expiresAtLocal"],
      });
    }
    if (
      expiresAtLocal !== "" &&
      LOCAL_DATETIME_PATTERN.test(expiresAtLocal) &&
      publishMode === "schedule" &&
      LOCAL_DATETIME_PATTERN.test(publishAtLocal) &&
      new Date(expiresAtLocal).getTime() <= new Date(publishAtLocal).getTime()
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Expiry must be after the publish time",
        path: ["expiresAtLocal"],
      });
    }
  });
export type AnnouncementFormValues = z.infer<typeof announcementFormSchema>;

/** ISO instant on the wire (SA-serializable) → `Date` after parse. */
const IsoInstantSchema = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));

export const CreateAnnouncementInputSchema = z.object({
  title: TitleSchema,
  body: BodySchema,
  sendSms: z.boolean(),
  targets: TargetsSchema,
  /** `draft` needs `announcements:create`; the others `announcements:approve`. */
  mode: z.enum(["draft", "now", "schedule"]),
  /** Required when `mode = 'schedule'`. */
  publishAt: IsoInstantSchema.optional(),
  expiresAt: IsoInstantSchema.nullable().optional(),
});
/** Wire shape (what the client passes the Server Action). */
export type CreateAnnouncementInput = z.input<
  typeof CreateAnnouncementInputSchema
>;

export const UpdateDraftInputSchema = z.object({
  announcementId: z.uuid(),
  title: TitleSchema,
  body: BodySchema,
  sendSms: z.boolean(),
  targets: TargetsSchema,
  expiresAt: IsoInstantSchema.nullable().optional(),
});
export type UpdateDraftInput = z.input<typeof UpdateDraftInputSchema>;

export const ScheduleAnnouncementInputSchema = z.object({
  announcementId: z.uuid(),
  publishAt: IsoInstantSchema,
  expiresAt: IsoInstantSchema.nullable().optional(),
});
export type ScheduleAnnouncementInput = z.input<
  typeof ScheduleAnnouncementInputSchema
>;

export const AnnouncementIdInputSchema = z.object({
  announcementId: z.uuid(),
});
export type AnnouncementIdInput = z.infer<typeof AnnouncementIdInputSchema>;

export const PreviewAudienceInputSchema = z.object({
  targets: TargetsSchema,
});
export type PreviewAudienceInput = z.infer<typeof PreviewAudienceInputSchema>;

/* -------------------------------------------------------------------------- *
 * Read DTOs (Server-Action reads — notifications tables are category O)
 * -------------------------------------------------------------------------- */

export const ANNOUNCEMENT_STATUSES = [
  "draft",
  "scheduled",
  "published",
  "expired",
  "cancelled",
] as const;
export type AnnouncementStatusValue = (typeof ANNOUNCEMENT_STATUSES)[number];

export const ANNOUNCEMENT_STATUS_LABEL: Record<AnnouncementStatusValue, string> =
  {
    draft: "Draft",
    scheduled: "Scheduled",
    published: "Published",
    expired: "Expired",
    cancelled: "Cancelled",
  };

export interface AnnouncementTargetDto {
  targetType: AnnouncementTargetTypeValue;
  classId: string | null;
  sectionId: string | null;
  batchId: string | null;
  /** Server-joined human label ("Class 9th — Sec A"). */
  label: string;
}

export interface AnnouncementListItemDto {
  id: string;
  title: string;
  status: AnnouncementStatusValue;
  sendSms: boolean;
  publishAt: string | null; // ISO instant
  expiresAt: string | null;
  createdAt: string;
  targets: AnnouncementTargetDto[];
  audienceSummary: string;
  /** SMS notifications fanned out (unique phones); `null` pre-publish. */
  smsReach: number | null;
  /** In-app notifications fanned out (teacher users); `null` pre-publish. */
  inAppReach: number | null;
  readCount: number;
}

/** Per-channel fan-out outcome counts (from 09's notification rows). */
export interface ChannelDeliveryStatsDto {
  channel: "in_app" | "sms" | "push";
  total: number;
  sent: number;
  delivered: number;
  failed: number;
  skipped: number;
  queued: number;
}

export interface AnnouncementReadEntryDto {
  userId: string;
  fullName: string;
  role: string;
  readAt: string; // ISO instant
}

export interface AnnouncementDetailDto extends AnnouncementListItemDto {
  body: string;
  approvedByName: string | null;
  createdByName: string | null;
  stats: ChannelDeliveryStatsDto[];
  reads: AnnouncementReadEntryDto[];
  /** reads ÷ in-app recipients, 0–1; `null` when there are no user targets. */
  readRate: number | null;
  /** Total billed SMS segments across deliveries (integer paisa cost next). */
  smsSegments: number | null;
  smsCostPaisa: string | null;
}

export interface AudiencePreviewDto {
  /** Unique guardian phones — "will reach N parents (SMS)". */
  parents: number;
  /** Students covered by the student-flavored targets. */
  students: number;
  /** Active teacher users — "M teachers (in-app)". */
  teachers: number;
  /** Up to 5 sample student names (08 §3.3 previewAudience contract). */
  sampleStudents: string[];
}
