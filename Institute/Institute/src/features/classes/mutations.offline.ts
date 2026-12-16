import { newId } from "@/lib/ids";
import { MUTATION_TYPES } from "@/lib/sync-protocol";
import type { OfflineDb } from "@/offline/db";
import {
  getSyncClient,
  registerMasterTable,
  type MasterCreateArgs,
  type MasterUpdateArgs,
} from "@/offline/register";

import {
  batchFormSchema,
  classFormSchema,
  renameSchema,
  sectionFormSchema,
  sessionBatchFormSchema,
  type BatchFormInput,
  type ClassFormInput,
  type SectionFormInput,
  type SessionBatchFormInput,
} from "./schemas";

/**
 * Classes-module offline write path (03 §10.2: structure creates/edits are
 * OB `master.create`/`master.update` — sync cat. M; there are no `classes.*`
 * wire types). Every enqueuer Zod-validates the module schema, then submits
 * through `getSyncClient(db).enqueue` — the single write path even when
 * online (sync spec §5.2). `entityIds` list every touched entity plus
 * structural parents, so a dead-lettered parent parks its dependents.
 *
 * Registered here (the module contribution): `academic_sessions` joins the
 * client master-table whitelist. Stage C registered its SERVER config
 * (handlers/master-tables/academic.ts) but only whitelisted
 * classes/sections/batches/subjects client-side; the create-batch wizard is
 * offline-capable per the module spec, so the session row must travel too.
 * `is_current` is deliberately NOT writable through this path — the
 * single-current invariant is the `setCurrentSession` Server Action's job.
 */

registerMasterTable("academic_sessions");

/** Update payload: the row `version` the edit was made against + changes. */
export interface MasterEdit<TChanges> {
  id: string;
  baseVersion: number;
  changes: TChanges;
}

async function enqueueCreate(
  db: OfflineDb,
  args: MasterCreateArgs,
  entityIds: readonly string[],
): Promise<void> {
  await getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterCreate,
    args,
    entityIds,
  });
}

async function enqueueUpdate(
  db: OfflineDb,
  args: MasterUpdateArgs,
  entityIds: readonly string[],
): Promise<void> {
  await getSyncClient(db).enqueue({
    type: MUTATION_TYPES.masterUpdate,
    args,
    entityIds,
  });
}

/* -------------------------------------------------------------------------- *
 * classes
 * -------------------------------------------------------------------------- */

export async function enqueueCreateClass(
  db: OfflineDb,
  input: ClassFormInput,
): Promise<{ classId: string }> {
  const data = classFormSchema.parse(input);
  const classId = newId();
  await enqueueCreate(
    db,
    {
      table: "classes",
      id: classId,
      data: { name: data.name, level_order: data.levelOrder },
    },
    [classId],
  );
  return { classId };
}

export async function enqueueUpdateClass(
  db: OfflineDb,
  edit: MasterEdit<Partial<ClassFormInput>>,
): Promise<void> {
  const data = classFormSchema.partial().parse(edit.changes);
  await enqueueUpdate(
    db,
    {
      table: "classes",
      id: edit.id,
      baseVersion: edit.baseVersion,
      changedFields: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.levelOrder !== undefined
          ? { level_order: data.levelOrder }
          : {}),
      },
    },
    [edit.id],
  );
}

/* -------------------------------------------------------------------------- *
 * sections
 * -------------------------------------------------------------------------- */

export async function enqueueCreateSection(
  db: OfflineDb,
  input: SectionFormInput,
): Promise<{ sectionId: string }> {
  const data = sectionFormSchema.parse(input);
  const sectionId = newId();
  await enqueueCreate(
    db,
    {
      table: "sections",
      id: sectionId,
      data: { class_id: data.classId, name: data.name, capacity: data.capacity },
    },
    [sectionId, data.classId],
  );
  return { sectionId };
}

export async function enqueueUpdateSection(
  db: OfflineDb,
  edit: MasterEdit<Partial<Pick<SectionFormInput, "name" | "capacity">>>,
): Promise<void> {
  const data = sectionFormSchema
    .pick({ name: true, capacity: true })
    .partial()
    .parse(edit.changes);
  await enqueueUpdate(
    db,
    {
      table: "sections",
      id: edit.id,
      baseVersion: edit.baseVersion,
      changedFields: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.capacity !== undefined ? { capacity: data.capacity } : {}),
      },
    },
    [edit.id],
  );
}

/* -------------------------------------------------------------------------- *
 * academic sessions + batches
 * -------------------------------------------------------------------------- */

/**
 * The create-batch wizard (07 §1.1): one name + dates creates the session
 * AND its default batch (named after the session), as two queued master
 * creates. The batch's `entityIds` include the session id, so if the session
 * dead-letters the batch parks with it instead of applying against nothing.
 */
export async function enqueueCreateSessionWithBatch(
  db: OfflineDb,
  input: SessionBatchFormInput,
): Promise<{ sessionId: string; batchId: string }> {
  const data = sessionBatchFormSchema.parse(input);
  const sessionId = newId();
  const batchId = newId();
  await enqueueCreate(
    db,
    {
      table: "academic_sessions",
      id: sessionId,
      data: {
        name: data.name,
        start_date: data.startDate,
        end_date: data.endDate,
      },
    },
    [sessionId],
  );
  await enqueueCreate(
    db,
    {
      table: "batches",
      id: batchId,
      data: {
        academic_session_id: sessionId,
        name: data.name,
        status: "active",
      },
    },
    [batchId, sessionId],
  );
  return { sessionId, batchId };
}

export async function enqueueUpdateSession(
  db: OfflineDb,
  edit: MasterEdit<Partial<SessionBatchFormInput>>,
): Promise<void> {
  const changedFields: Record<string, unknown> = {};
  if (edit.changes.name !== undefined) {
    changedFields["name"] = renameSchema.parse({ name: edit.changes.name }).name;
  }
  if (edit.changes.startDate !== undefined) {
    changedFields["start_date"] = edit.changes.startDate;
  }
  if (edit.changes.endDate !== undefined) {
    changedFields["end_date"] = edit.changes.endDate;
  }
  await enqueueUpdate(
    db,
    {
      table: "academic_sessions",
      id: edit.id,
      baseVersion: edit.baseVersion,
      changedFields,
    },
    [edit.id],
  );
}

/** A second cohort under an existing session (morning/evening — 07 §1.1). */
export async function enqueueCreateBatch(
  db: OfflineDb,
  input: BatchFormInput,
): Promise<{ batchId: string }> {
  const data = batchFormSchema.parse(input);
  const batchId = newId();
  await enqueueCreate(
    db,
    {
      table: "batches",
      id: batchId,
      data: {
        academic_session_id: data.academicSessionId,
        name: data.name,
        status: "active",
      },
    },
    [batchId, data.academicSessionId],
  );
  return { batchId };
}

export async function enqueueRenameBatch(
  db: OfflineDb,
  edit: MasterEdit<{ name: string }>,
): Promise<void> {
  const data = renameSchema.parse(edit.changes);
  await enqueueUpdate(
    db,
    {
      table: "batches",
      id: edit.id,
      baseVersion: edit.baseVersion,
      changedFields: { name: data.name },
    },
    [edit.id],
  );
}
