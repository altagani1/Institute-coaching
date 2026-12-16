"use client";

import type { Role } from "@/lib/permissions";
import type { OfflineDb } from "@/offline/db";
import { useLiveData } from "@/offline/read";
import { getOfflineSession } from "@/offline/session-cache";
import { useSyncContext } from "@/offline/use-sync";

/**
 * Question-bank client hooks. The module itself is ONLINE-ONLY (category O:
 * questions/papers never enter the Dexie mirror) — these hooks only read the
 * synced MASTER tables (subjects/classes/teacher_assignments, category R)
 * for the pickers, exactly like the rest of the app: pickers filter
 * instantly against local data, all question-bank reads/writes travel over
 * Server Actions.
 */

function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export interface QuestionBankScope {
  db: OfflineDb;
  role: Role;
  userId: string;
}

export function useQuestionBankScope(): QuestionBankScope | undefined {
  const ctx = useSyncContext();
  const session = useLiveData(
    () => (ctx === null ? undefined : getOfflineSession(ctx.db)),
    [ctx?.db.name],
  );
  if (ctx === null || session === undefined) return undefined;
  return { db: ctx.db, role: session.role, userId: session.userId };
}

export interface PickerOption {
  value: string;
  label: string;
}

/**
 * Subjects for the pickers. For teachers the mirror's `teacher_assignments`
 * only ever contains their OWN rows (pull-bucket scoping), so restricting to
 * assigned subject ids reproduces ADR-5 row 10 "(own)" — UX only, the
 * services re-authorize on every call.
 */
export function useSubjectOptions(
  db: OfflineDb | undefined,
  role: Role | undefined,
): PickerOption[] | undefined {
  return useLiveData(async () => {
    if (db === undefined || role === undefined) return undefined;
    const subjects = await db.subjects.toArray();
    let allowed: ReadonlySet<string> | null = null;
    if (role === "teacher") {
      const assignments = await db.teacher_assignments.toArray();
      allowed = new Set(
        assignments.flatMap((row) =>
          row["deleted_at"] == null && typeof row["subject_id"] === "string"
            ? [row["subject_id"]]
            : [],
        ),
      );
    }
    return subjects
      .filter(
        (row) =>
          row["deleted_at"] == null &&
          (allowed === null || allowed.has(row.id)),
      )
      .map((row) => ({ value: row.id, label: textOf(row["name"], "?") }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [db?.name, role]);
}

export function useClassOptions(
  db: OfflineDb | undefined,
): PickerOption[] | undefined {
  return useLiveData(async () => {
    if (db === undefined) return undefined;
    const classes = await db.classes.toArray();
    return classes
      .filter((row) => row["deleted_at"] == null)
      .sort(
        (a, b) => Number(a["level_order"] ?? 0) - Number(b["level_order"] ?? 0),
      )
      .map((row) => ({ value: row.id, label: textOf(row["name"], "?") }));
  }, [db?.name]);
}
