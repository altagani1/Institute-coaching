import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { AppError } from "@/lib/errors";
import { compareHlc, decodeHlc, encodeHlc, type Hlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  toRowVersionString,
  type HlcString,
  type PushConflict,
} from "@/lib/sync-protocol";
import type { TenantTransaction } from "@/server/db/rls";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  assertMasterPermission,
  assertMasterUnique,
  masterDelegate,
  parseMutationArgs,
  requireMasterTable,
  validateMasterFields,
  type ValidatedFields,
} from "@/server/services/sync/handlers/master-shared";
import type { MasterTableConfig } from "@/server/services/sync/handlers/master-tables/registry";
import type {
  RebaseHandler,
  SyncApplyContext,
} from "@/server/services/sync/handlers/registry";
import { allocateRowVersion } from "@/server/services/sync/stamp";
import type { OutboxMutation } from "@/lib/sync-protocol";

/**
 * `master.update` — field-level LWW rebase for category-M tables
 * (sync-decision §6 M, 05 §4.2 walkthrough).
 *
 * - `baseVersion == version` → fast path: apply every changed field.
 * - Else compare the (clamped) mutation HLC per changed field against
 *   `field_hlc[field]`: newer wins, older is dropped PER FIELD — disjoint
 *   concurrent edits both survive. Tables without a `field_hlc` column
 *   (e.g. `academic_sessions`, no FHLC pack per 02) degrade to whole-row
 *   HLC LWW on the stale path.
 * - Every losing value is archived to `sync_conflicts` (admin review
 *   surface); the ack is still `applied` with the losers listed in
 *   `conflicts` — observability, not control flow (05 §4.2).
 * - Winner fields are written with `version++`, a fresh `row_version`, and
 *   the row `hlc` advanced to the newest write; audited `source: 'sync'`
 *   with changed fields only.
 */

const MasterUpdateArgsSchema = z.object({
  table: z.string(),
  id: z.uuid(),
  /** Row `version` the client edited against (ADR-6). */
  baseVersion: z.int().min(1),
  /** Changed wire fields only (snake_case). */
  changedFields: z
    .record(z.string(), z.unknown())
    .refine((value) => Object.keys(value).length > 0, {
      message: "changedFields must not be empty",
    }),
});

export interface FieldMergePlan {
  /** Wire columns to apply. */
  applied: string[];
  /** Wire columns dropped, with the HLC that beat them. */
  conflicts: { field: string; winningHlc: string }[];
}

/**
 * Pure merge decision (exported for unit/property tests). `fieldHlc` values
 * and `rowHlc` are encoded HLC strings as stored; `incoming` is the clamped
 * mutation HLC. A field with no `field_hlc` entry has never been touched
 * since FHLC stamping began → the incoming edit applies (05 §4.2 "address:
 * no newer field_hlc → APPLY"). Ties lose: an equal HLC can only be the same
 * write replayed, and idempotency answers replays before merge runs.
 */
export function planFieldMerge(input: {
  baseVersion: number;
  currentVersion: number;
  rowHlc: string;
  fieldHlc: Record<string, string>;
  hasFieldHlc: boolean;
  incoming: Hlc;
  fields: readonly string[];
}): FieldMergePlan {
  if (input.baseVersion === input.currentVersion) {
    return { applied: [...input.fields], conflicts: [] };
  }

  if (!input.hasFieldHlc) {
    // Whole-row LWW fallback for tables without the FHLC pack.
    const incomingWins = compareHlc(input.incoming, decodeHlc(input.rowHlc)) > 0;
    return incomingWins
      ? { applied: [...input.fields], conflicts: [] }
      : {
          applied: [],
          conflicts: input.fields.map((field) => ({
            field,
            winningHlc: input.rowHlc,
          })),
        };
  }

  const applied: string[] = [];
  const conflicts: { field: string; winningHlc: string }[] = [];
  for (const field of input.fields) {
    const stored = input.fieldHlc[field];
    if (stored === undefined || compareHlc(input.incoming, decodeHlc(stored)) > 0) {
      applied.push(field);
    } else {
      conflicts.push({ field, winningHlc: stored });
    }
  }
  return { applied, conflicts };
}

function pick(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, source[key]]));
}

/** Row snapshot of the changed columns, wire-shaped, for the audit `before`. */
function wireSnapshot(
  config: MasterTableConfig,
  row: Record<string, unknown>,
  columns: readonly string[],
): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const column of columns) {
    const field = config.fields[column];
    if (field === undefined) continue;
    const value = row[field.field];
    snapshot[column] =
      field.civilDate === true && value instanceof Date
        ? value.toISOString().slice(0, 10)
        : value;
  }
  return snapshot;
}

async function archiveConflicts(
  tx: TenantTransaction,
  ctx: SyncApplyContext,
  mutation: OutboxMutation,
  config: MasterTableConfig,
  entityId: string,
  wire: Record<string, unknown>,
  conflicts: FieldMergePlan["conflicts"],
): Promise<PushConflict[]> {
  const records: PushConflict[] = [];
  for (const conflict of conflicts) {
    await tx.syncConflict.create({
      data: {
        id: newId(),
        instituteId: ctx.tenant.instituteId,
        tableName: config.table,
        entityId,
        field: conflict.field,
        losingValue: wire[conflict.field] as Prisma.InputJsonValue,
        losingHlc: mutation.hlc,
        winningHlc: conflict.winningHlc,
        losingMutationDeviceId: ctx.deviceId,
        losingMutationId: BigInt(mutation.mutationId),
      },
    });
    records.push({
      table: config.table,
      entityId,
      field: conflict.field,
      losingHlc: mutation.hlc,
      winningHlc: conflict.winningHlc as HlcString,
    });
  }
  return records;
}

/** Concurrent-writer retries within the mutation transaction. */
const UPDATE_ATTEMPTS = 3;

export const masterUpdateHandler: RebaseHandler = async (tx, ctx, mutation) => {
  const args = parseMutationArgs(MasterUpdateArgsSchema, mutation.args);
  const config = requireMasterTable(args.table);
  assertMasterPermission(ctx.tenant.role, config.updatePermission);

  const { wire, prisma, prismaFieldsByColumn }: ValidatedFields =
    validateMasterFields(config, args.changedFields, "update");
  const delegate = masterDelegate(tx, config.delegate);
  const columns = Object.keys(wire);
  const hlcString = encodeHlc(ctx.clampedHlc);

  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
    // Soft-delete default applies: a tombstoned row rejects as not-found.
    const row = await delegate.findFirst({ where: { id: args.id } });
    if (row === null) {
      throw new AppError(
        config.notFoundCode,
        `The ${config.entity} being edited does not exist.`,
        404,
      );
    }

    const currentVersion = row["version"] as number;
    const rowHlc = row["hlc"] as string;
    const fieldHlc = (row["fieldHlc"] ?? {}) as Record<string, string>;

    const plan = planFieldMerge({
      baseVersion: args.baseVersion,
      currentVersion,
      rowHlc,
      fieldHlc,
      hasFieldHlc: config.hasFieldHlc,
      incoming: ctx.clampedHlc,
      fields: columns,
    });

    if (plan.applied.length === 0) {
      // Every field lost LWW — nothing to write; still `applied` (05 §4.2).
      const conflicts = await archiveConflicts(
        tx,
        ctx,
        mutation,
        config,
        args.id,
        wire,
        plan.conflicts,
      );
      return {
        mutationId: mutation.mutationId,
        status: "applied",
        effects: { rowVersions: [] },
        ...(conflicts.length > 0 ? { conflicts } : {}),
      };
    }

    const appliedWire = pick(wire, plan.applied);
    const appliedPrisma = pick(
      prisma,
      plan.applied.flatMap(
        (column) =>
          prismaFieldsByColumn[column] ?? [config.fields[column]?.field ?? column],
      ),
    );

    // Duplicate guard when a unique member changes (merged with row values).
    if (config.uniqueBy?.columns.some((c) => plan.applied.includes(c)) === true) {
      const merged: Record<string, unknown> = { ...row, ...appliedPrisma };
      await assertMasterUnique(tx, config, merged, args.id);
    }

    const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
    const nextRowHlc =
      compareHlc(ctx.clampedHlc, decodeHlc(rowHlc)) > 0 ? hlcString : rowHlc;
    const nextFieldHlc = config.hasFieldHlc
      ? {
          ...fieldHlc,
          ...Object.fromEntries(plan.applied.map((c) => [c, hlcString])),
        }
      : undefined;

    // Optimistic `version` guard: a concurrent committed write moves the
    // version and we re-read + re-plan (READ COMMITTED sees it).
    const updated = await delegate.updateMany({
      where: { id: args.id, version: currentVersion },
      data: {
        ...appliedPrisma,
        version: { increment: 1 },
        rowVersion,
        hlc: nextRowHlc,
        updatedBy: ctx.tenant.userId,
        ...(nextFieldHlc !== undefined ? { fieldHlc: nextFieldHlc } : {}),
      },
    });
    if (updated.count === 0) continue;

    // Archive losers only after the winning write landed (a version-guard
    // retry must not duplicate conflict rows).
    const conflicts = await archiveConflicts(
      tx,
      ctx,
      mutation,
      config,
      args.id,
      wire,
      plan.conflicts,
    );

    await writeAudit(tx, ctx.tenant, {
      action: `${config.module}.${config.entity}.updated`,
      entityType: config.entity,
      entityId: args.id,
      before: wireSnapshot(config, row, plan.applied) as Prisma.InputJsonValue,
      after: appliedWire as Prisma.InputJsonValue,
      source: "sync",
    });

    return {
      mutationId: mutation.mutationId,
      status: "applied",
      effects: { rowVersions: [toRowVersionString(rowVersion)] },
      ...(conflicts.length > 0 ? { conflicts } : {}),
    };
  }

  // Transient by classification (INT_*): the batch aborts and the client
  // retries the push; nothing was recorded for this mutation.
  throw new AppError(
    "INT_SYNC_WRITE_CONFLICT",
    "The row kept changing under the merge — retry the push.",
    503,
  );
};
