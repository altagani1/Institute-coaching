import { newId } from "@/lib/ids";
import { MUTATION_TYPES } from "@/lib/sync-protocol";
import type { OfflineDb } from "@/offline/db";
import { getSyncClient } from "@/offline/register";

import { subjectFormSchema, type SubjectFormInput } from "./schemas";

/**
 * Subjects-module offline write path (03 §10.2: OB `master.create` /
 * `master.update` on `subjects` — already client-whitelisted by Stage C, so
 * no `registerMasterTable` call here). Teacher-assignment writes are NOT in
 * this file: 03 fixes them as a Server Action (`assignTeacher`, scope-bump
 * semantics) — see `actions.ts`.
 */

export async function enqueueCreateSubject(
  db: OfflineDb,
  input: SubjectFormInput,
): Promise<{ subjectId: string }> {
  const data = subjectFormSchema.parse(input);
  const subjectId = newId();
  await getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterCreate,
    args: {
      table: "subjects",
      id: subjectId,
      data: { name: data.name, code: data.code },
    },
    entityIds: [subjectId],
  });
  return { subjectId };
}

export async function enqueueUpdateSubject(
  db: OfflineDb,
  edit: { id: string; baseVersion: number; changes: Partial<SubjectFormInput> },
): Promise<void> {
  const data = subjectFormSchema.partial().parse(edit.changes);
  await getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterUpdate,
    args: {
      table: "subjects",
      id: edit.id,
      baseVersion: edit.baseVersion,
      changedFields: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.code !== undefined ? { code: data.code } : {}),
      },
    },
    entityIds: [edit.id],
  });
}
