import type { Transaction } from "dexie";

import {
  ENTER_MARKS_MUTATION_TYPE,
  ENTER_MARKS_OP_SCHEMA,
  EnterMarksArgsSchema,
  type EnterMarksArgs,
} from "@/lib/marks";
import type { MirrorRow, OfflineDb } from "@/offline/db";
import {
  getSyncClient,
  registerAckApplier,
  registerMutation,
  type AckedPushResult,
  type EnqueuedMutation,
  type OptimisticContext,
} from "@/offline/register";

/**
 * Client wiring for `marks.enterMarks` (the module-kit contract): mutation
 * registration + optimistic mirror writes, the ack applier that adopts the
 * server's canonical entry ids after the per-cell natural-key merge, and the
 * typed enqueuer — the SINGLE write path for marks entry, online or offline
 * (05 §5.2; sync spec §6 S-category).
 *
 * Registered once at app start via the one-line import in
 * `src/offline/bootstrap-registrations.ts`.
 *
 * Standard 5 s post-enqueue debounce (05 §3.2 grants the bypass to
 * `fees.recordPayment` ONLY); marks entry is not in
 * `CAPTURE_ONLY_MUTATION_TYPES` — past the auth grace window teachers must
 * re-login before entering marks (sync-decision §7 lists only cash capture
 * and attendance as capture-only).
 */

/* -------------------------------------------------------------------------- *
 * Optimistic apply — `_pending` mirror rows keyed by the natural key
 * -------------------------------------------------------------------------- */

async function applyEnterMarksOptimistic(
  tx: Transaction,
  args: EnterMarksArgs,
  ctx: OptimisticContext,
): Promise<void> {
  const entries = tx.table<MirrorRow, string>("mark_entries");
  for (const cell of args.entries) {
    // The mirror carries the natural-key compound index — adopt an existing
    // cell's id so a correction updates in place instead of forking a row.
    const existing = await entries
      .where("[test_session_id+student_id+subject_id]")
      .equals([args.testSessionId, cell.studentId, args.subjectId])
      .first();
    await entries.put({
      ...(existing ?? {}),
      id: existing?.id ?? cell.entryId,
      test_id: args.testId,
      test_session_id: args.testSessionId,
      subject_id: args.subjectId,
      student_id: cell.studentId,
      obtained_marks: cell.obtainedMarks,
      is_absent: cell.isAbsent,
      remarks: cell.remarks ?? null,
      _pending: true,
      _hlc: ctx.hlc,
    });
  }
}

registerMutation<EnterMarksArgs>({
  type: ENTER_MARKS_MUTATION_TYPE,
  opSchema: ENTER_MARKS_OP_SCHEMA,
  argsSchema: EnterMarksArgsSchema,
  optimisticApply: applyEnterMarksOptimistic,
});

/* -------------------------------------------------------------------------- *
 * Ack applier — adopt canonical entry ids from the per-cell merge (§6)
 * -------------------------------------------------------------------------- */

function stripMarkers(row: MirrorRow): MirrorRow {
  const { _pending: _p, _hlc: _h, ...rest } = row;
  return rest;
}

/**
 * On `applied`/`skipped`: re-key optimistic cells onto the canonical entry
 * ids (`effects.entryIds`) and clear `_pending` markers guarded by `_hlc`
 * (a newer local save has re-marked the cell and its own ack will clear it).
 * The pull in the same run replaces everything with canonical images; this
 * covers the ack-landed/pull-failed window so the grid never shows a phantom
 * duplicate cell.
 */
async function enterMarksAckApplier(
  db: OfflineDb,
  entry: { args: unknown; hlc: string },
  result: AckedPushResult,
): Promise<void> {
  const parsed = EnterMarksArgsSchema.safeParse(entry.args);
  if (!parsed.success) return;
  const args = parsed.data;
  const effects: Record<string, unknown> = result.effects ?? {};
  const entryIdMap =
    typeof effects["entryIds"] === "object" && effects["entryIds"] !== null
      ? (effects["entryIds"] as Record<string, string>)
      : {};

  await db.transaction("rw", [db.mark_entries], async () => {
    for (const cell of args.entries) {
      const canonicalId = entryIdMap[cell.entryId] ?? cell.entryId;
      if (canonicalId !== cell.entryId) {
        const local = await db.mark_entries.get(cell.entryId);
        if (local !== undefined) {
          await db.mark_entries.delete(cell.entryId);
          const canonical = await db.mark_entries.get(canonicalId);
          if (canonical === undefined) {
            await db.mark_entries.put({
              ...stripMarkers(local),
              id: canonicalId,
            });
          }
        }
        continue;
      }
      await db.mark_entries
        .where(":id")
        .equals(cell.entryId)
        .modify((row: MirrorRow) => {
          if (row._hlc !== undefined && row._hlc !== entry.hlc) return;
          delete row._pending;
          delete row._hlc;
        });
    }
  });
}

registerAckApplier(ENTER_MARKS_MUTATION_TYPE, enterMarksAckApplier);

/* -------------------------------------------------------------------------- *
 * Typed enqueuer — the single write path (05 §5.2)
 * -------------------------------------------------------------------------- */

/**
 * Zod-validate and enqueue one grid save (ONE batched mutation per save
 * action — the grid collects dirty cells). `entityIds` carry the test id AND
 * every cell's entry id so per-cell pending chips and poison-chain parking
 * track both granularities.
 */
export async function enqueueEnterMarks(
  db: OfflineDb,
  args: EnterMarksArgs,
): Promise<EnqueuedMutation> {
  const parsed = EnterMarksArgsSchema.parse(args);
  return getSyncClient(db).enqueue({
    type: ENTER_MARKS_MUTATION_TYPE,
    args: parsed,
    entityIds: [parsed.testId, ...parsed.entries.map((cell) => cell.entryId)],
  });
}
