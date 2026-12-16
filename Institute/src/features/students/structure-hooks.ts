"use client";

import type { MirrorRow, OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { useSyncContext } from "@/offline/use-sync";

/**
 * Students-module reads over the STRUCTURE mirror tables (batches, classes,
 * sections, subjects) for pickers and label lookups. Kept inside this
 * feature — ADR-1 module boundaries forbid feature→feature imports, so each
 * module owns its (tiny) hook layer over the shared Dexie mirror.
 */

export interface StructBatchRow extends MirrorRow {
  name: string;
  status: "active" | "closed";
}

export interface StructClassRow extends MirrorRow {
  name: string;
  level_order: number;
}

export interface StructSectionRow extends MirrorRow {
  class_id: string;
  name: string;
  capacity: number;
}

export interface StructSubjectRow extends MirrorRow {
  name: string;
  code: string;
}

const live = <T extends { deleted_at?: string | null }>(rows: T[]): T[] =>
  rows.filter((row) => row.deleted_at == null);

/** The mounted offline scope's database, or `null` (SSR / no sync session). */
export function useOfflineDb(): OfflineDb | null {
  return useSyncContext()?.db ?? null;
}

export function useBatches(db: OfflineDb | null): StructBatchRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.batches.toArray()) as StructBatchRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

export function useClasses(db: OfflineDb | null): StructClassRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.classes.toArray()) as StructClassRow[]);
    return rows.sort((a, b) => a.level_order - b.level_order);
  }, [db?.name]);
}

export function useSections(db: OfflineDb | null): StructSectionRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.sections.toArray()) as StructSectionRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}

export function useSubjects(db: OfflineDb | null): StructSubjectRow[] | undefined {
  return useLiveData(async () => {
    if (db === null) return undefined;
    const rows = live((await db.subjects.toArray()) as StructSubjectRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }, [db?.name]);
}
