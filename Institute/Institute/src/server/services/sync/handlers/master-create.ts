import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { encodeHlc } from "@/lib/hlc";
import { toRowVersionString } from "@/lib/sync-protocol";
import { writeAudit } from "@/server/services/audit/write-audit";
import {
  assertMasterPermission,
  assertMasterReferences,
  assertMasterUnique,
  masterDelegate,
  parseMutationArgs,
  requireMasterTable,
  validateMasterFields,
} from "@/server/services/sync/handlers/master-shared";
import type { RebaseHandler } from "@/server/services/sync/handlers/registry";
import { allocateRowVersion, syncCreateStamp } from "@/server/services/sync/stamp";

/**
 * `master.create` — generic category-M row creation (sync-decision §4;
 * 03 §5 catalog: classes/sections/batches/subjects structure creates and,
 * in later stages, admissions travel AS this type with a whitelisted
 * `args.table` discriminator).
 *
 * Rebase semantics: re-verify authz → validate against the field whitelist →
 * FK + duplicate checks against CURRENT state → allocate `row_version` →
 * insert with `version = 1`, row HLC = clamped mutation HLC, `field_hlc`
 * seeding every written column (FHLC tables) → audit `source: 'sync'`.
 *
 * Replay of the same client-minted UUID (the ADR-3 secondary uniqueness
 * guard, e.g. after a dead-letter replay) acks `applied` without writing —
 * `effects.alreadyExisted: true`.
 */

const MasterCreateArgsSchema = z.object({
  table: z.string(),
  /** Client-minted UUIDv7 primary key (ADR-3). */
  id: z.uuid(),
  /** Wire row image, snake_case, validated against the whitelist. */
  data: z.record(z.string(), z.unknown()),
});

export const masterCreateHandler: RebaseHandler = async (tx, ctx, mutation) => {
  const args = parseMutationArgs(MasterCreateArgsSchema, mutation.args);
  const config = requireMasterTable(args.table);
  assertMasterPermission(ctx.tenant.role, config.createPermission);

  const { wire, prisma } = validateMasterFields(config, args.data, "create");
  const delegate = masterDelegate(tx, config.delegate);

  // Idempotent by client UUID: `deletedAt: {}` disables the soft-delete
  // read default so a tombstoned id also counts as "exists". Append-only
  // tables (`softDelete: false`) have no tombstones to disable.
  const existing = await delegate.findFirst({
    where: {
      id: args.id,
      ...(config.softDelete === false ? {} : { deletedAt: {} }),
    },
    select: { id: true },
  });
  if (existing !== null) {
    return {
      mutationId: mutation.mutationId,
      status: "applied",
      effects: { rowVersions: [], alreadyExisted: true },
    };
  }

  await assertMasterReferences(tx, config, wire);
  await assertMasterUnique(tx, config, prisma);

  const rowVersion = await allocateRowVersion(tx, ctx.tenant.instituteId);
  const hlcString = encodeHlc(ctx.clampedHlc);
  await delegate.create({
    data: {
      id: args.id,
      ...prisma,
      ...syncCreateStamp({
        rowVersion,
        hlc: ctx.clampedHlc,
        actor: ctx.tenant.userId,
      }),
      ...(config.hasFieldHlc
        ? {
            fieldHlc: Object.fromEntries(
              Object.keys(wire).map((column) => [column, hlcString]),
            ),
          }
        : {}),
    },
  });

  await writeAudit(tx, ctx.tenant, {
    action: `${config.module}.${config.entity}.created`,
    entityType: config.entity,
    entityId: args.id,
    after: wire as Prisma.InputJsonValue,
    source: "sync",
  });

  return {
    mutationId: mutation.mutationId,
    status: "applied",
    effects: { rowVersions: [toRowVersionString(rowVersion)] },
  };
};
