"use client";

import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

import type {
  AnnouncementTargetTypeValue,
  TargetInput,
  TargetLabelLookup,
} from "./schemas";

/**
 * Announcements mirror reads (08 §3.3 / 06 §8.4: "announcements remain
 * readable offline — category R, pulled"). The pull bucket ships only
 * PUBLISHED/EXPIRED rows (buckets.ts), so these hooks are the read path for
 * the teacher/receptionist reader surface and the offline fallback of the
 * management screen. Reach/read/delivery stats are ONLINE enrichments
 * (category O notification tables) and never come from the mirror.
 */

/** Wire-format announcement row (serialize.ts snake_case). */
export interface AnnouncementMirrorRow extends MirrorRow {
  title: string;
  body: string;
  status: "draft" | "scheduled" | "published" | "expired" | "cancelled";
  publish_at: string | null;
  expires_at: string | null;
  send_sms: boolean;
  deleted_at?: string | null;
}

/** Wire-format target row. */
export interface AnnouncementTargetMirrorRow extends MirrorRow {
  announcement_id: string;
  target_type: AnnouncementTargetTypeValue;
  class_id: string | null;
  section_id: string | null;
  batch_id: string | null;
}

interface NamedMirrorRow extends MirrorRow {
  name: string;
  deleted_at?: string | null;
}

/** The mounted offline scope's database, or `null` (SSR / no sync session). */
export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

/** Live, unexpired published announcements, newest first. */
export function usePublishedAnnouncements(
  db: OfflineDb | null,
): AnnouncementMirrorRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const nowIso = new Date().toISOString();
    const rows = (await db.announcements.toArray()) as AnnouncementMirrorRow[];
    return rows
      .filter(
        (row) =>
          row.deleted_at == null &&
          row.status === "published" &&
          (row.expires_at == null || row.expires_at > nowIso),
      )
      .sort((a, b) => (b.publish_at ?? "").localeCompare(a.publish_at ?? ""));
  }, [db?.name]);
}

export function toTargetInput(row: AnnouncementTargetMirrorRow): TargetInput {
  switch (row.target_type) {
    case "class":
      return { targetType: "class", classId: row.class_id ?? "" };
    case "section":
      return {
        targetType: "section",
        classId: row.class_id ?? "",
        sectionId: row.section_id ?? "",
      };
    case "batch":
      return { targetType: "batch", batchId: row.batch_id ?? "" };
    case "teachers":
      return { targetType: "teachers" };
    case "parents":
      return { targetType: "parents" };
    default:
      return { targetType: "all_students" };
  }
}

/** Targets grouped by announcement id (for audience chips in the reader). */
export function useAnnouncementTargets(
  db: OfflineDb | null,
): Map<string, TargetInput[]> | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = (await db.announcement_targets.toArray()) as
      AnnouncementTargetMirrorRow[];
    const grouped = new Map<string, TargetInput[]>();
    for (const row of rows) {
      const list = grouped.get(row.announcement_id) ?? [];
      list.push(toTargetInput(row));
      grouped.set(row.announcement_id, list);
    }
    return grouped;
  }, [db?.name]);
}

/** Structure-mirror options for the audience picker (cascading combos). */
export interface AudienceOptions {
  classes: { id: string; name: string }[];
  /** class_id → its sections. */
  sectionsByClass: Map<string, { id: string; name: string }[]>;
  batches: { id: string; name: string }[];
}

interface SectionMirrorRow extends NamedMirrorRow {
  class_id: string;
}

export function useAudienceOptions(
  db: OfflineDb | null,
): AudienceOptions | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const classes = (await db.classes.toArray()) as NamedMirrorRow[];
    const sections = (await db.sections.toArray()) as SectionMirrorRow[];
    const batches = (await db.batches.toArray()) as NamedMirrorRow[];
    const live = <T extends NamedMirrorRow>(rows: T[]): T[] =>
      rows
        .filter((row) => row.deleted_at == null)
        .sort((a, b) => a.name.localeCompare(b.name));
    const sectionsByClass = new Map<string, { id: string; name: string }[]>();
    for (const section of live(sections)) {
      const list = sectionsByClass.get(section.class_id) ?? [];
      list.push({ id: section.id, name: section.name });
      sectionsByClass.set(section.class_id, list);
    }
    return {
      classes: live(classes).map((c) => ({ id: c.id, name: c.name })),
      sectionsByClass,
      batches: live(batches).map((b) => ({ id: b.id, name: b.name })),
    };
  }, [db?.name]);
}

/** Class/section/batch names from the structure mirror (label lookups). */
export function useTargetLabelLookup(
  db: OfflineDb | null,
): TargetLabelLookup | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const classes = (await db.classes.toArray()) as NamedMirrorRow[];
    const sections = (await db.sections.toArray()) as NamedMirrorRow[];
    const batches = (await db.batches.toArray()) as NamedMirrorRow[];
    const toMap = (rows: NamedMirrorRow[]): Map<string, string> =>
      new Map(
        rows
          .filter((row) => row.deleted_at == null)
          .map((row) => [row.id, row.name] as const),
      );
    return {
      classNames: toMap(classes),
      sectionNames: toMap(sections),
      batchNames: toMap(batches),
    };
  }, [db?.name]);
}
