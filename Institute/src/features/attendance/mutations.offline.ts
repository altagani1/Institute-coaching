import type { Transaction } from "dexie";

import {
  MARK_SHEET_MUTATION_TYPE,
  MARK_SHEET_OP_SCHEMA,
  MarkSheetArgsSchema,
  type MarkSheetArgs,
} from "@/lib/attendance";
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
 * Client wiring for `attendance.markSheet` (the module-kit contract):
 * mutation registration + optimistic mirror writes, the ack applier that
 * adopts the server's canonical sheet/entry ids, and the typed enqueuer —
 * the SINGLE write path for marking, online or offline (05 §5.2).
 *
 * Registered once at app start via the one-line import in
 * `src/offline/bootstrap-registrations.ts`.
 *
 * NOTE on triggers: `attendance.markSheet` keeps the standard 5 s
 * post-enqueue debounce. 05 §3.2 grants the bypass to `fees.recordPayment`
 * ONLY (cash wants the shortest at-risk window); attendance is already in
 * `CAPTURE_ONLY_MUTATION_TYPES` (grace-lapse capture, 05 §7) which is a
 * different, unrelated set.
 */

/* -------------------------------------------------------------------------- *
 * Optimistic apply — sheet + entries as `_pending` mirror rows (05 §5.3)
 * -------------------------------------------------------------------------- */

async function applyMarkSheetOptimistic(
  tx: Transaction,
  args: MarkSheetArgs,
  ctx: OptimisticContext,
): Promise<void> {
  const sheets = tx.table<MirrorRow, string>("attendance_sheets");
  const entries = tx.table<MirrorRow, string>("attendance_entries");

  const existingSheet = await sheets.get(args.sheetId);
  await sheets.put({
    ...(existingSheet ?? {}),
    id: args.sheetId,
    sheet_type: args.sheetType,
    class_id: args.classId ?? null,
    section_id: args.sectionId ?? null,
    batch_id: args.batchId ?? null,
    attendance_date: args.date,
    notes: args.notes ?? existingSheet?.["notes"] ?? null,
    _pending: true,
    _hlc: ctx.hlc,
  });

  for (const entry of args.entries) {
    const existing = await entries.get(entry.entryId);
    await entries.put({
      ...(existing ?? {}),
      id: entry.entryId,
      sheet_id: args.sheetId,
      student_id: entry.studentId ?? null,
      teacher_id: entry.teacherId ?? null,
      status: entry.status,
      remarks: entry.remarks ?? null,
      approval_status: entry.approvalStatus ?? null,
      _pending: true,
      _hlc: ctx.hlc,
    });
  }
}

registerMutation<MarkSheetArgs>({
  type: MARK_SHEET_MUTATION_TYPE,
  opSchema: MARK_SHEET_OP_SCHEMA,
  argsSchema: MarkSheetArgsSchema,
  optimisticApply: applyMarkSheetOptimistic,
});

/* -------------------------------------------------------------------------- *
 * Ack applier — adopt the canonical ids from the natural-key merge (§6)
 * -------------------------------------------------------------------------- */

function stripMarkers(row: MirrorRow): MirrorRow {
  const { _pending: _p, _hlc: _h, ...rest } = row;
  return rest;
}

/**
 * On `applied`/`skipped`: re-key the optimistic sheet/entries onto the
 * canonical ids (`effects.sheetId`, `effects.entryIds`) and clear `_pending`
 * markers guarded by `_hlc` (a newer local save has re-marked the row and
 * its own ack will clear it). The pull in the same run replaces everything
 * with canonical images; this applier covers the ack-landed/pull-failed
 * window so the register never shows a phantom second sheet.
 */
async function markSheetAckApplier(
  db: OfflineDb,
  entry: { args: unknown; hlc: string },
  result: AckedPushResult,
): Promise<void> {
  const parsed = MarkSheetArgsSchema.safeParse(entry.args);
  if (!parsed.success) return;
  const args = parsed.data;
  const effects: Record<string, unknown> = result.effects ?? {};
  const canonicalSheetId =
    typeof effects["sheetId"] === "string" ? effects["sheetId"] : args.sheetId;
  const entryIdMap =
    typeof effects["entryIds"] === "object" && effects["entryIds"] !== null
      ? (effects["entryIds"] as Record<string, string>)
      : {};

  await db.transaction(
    "rw",
    [db.attendance_sheets, db.attendance_entries],
    async () => {
      if (canonicalSheetId !== args.sheetId) {
        const local = await db.attendance_sheets.get(args.sheetId);
        if (local !== undefined) {
          await db.attendance_sheets.delete(args.sheetId);
          const canonical = await db.attendance_sheets.get(canonicalSheetId);
          if (canonical === undefined) {
            await db.attendance_sheets.put({
              ...stripMarkers(local),
              id: canonicalSheetId,
            });
          }
        }
        await db.attendance_entries
          .where("sheet_id")
          .equals(args.sheetId)
          .modify({ sheet_id: canonicalSheetId });
      } else {
        await db.attendance_sheets
          .where(":id")
          .equals(args.sheetId)
          .modify((row: MirrorRow) => {
            if (row._hlc !== undefined && row._hlc !== entry.hlc) return;
            delete row._pending;
            delete row._hlc;
          });
      }

      for (const wireEntry of args.entries) {
        const canonicalEntryId = entryIdMap[wireEntry.entryId] ?? wireEntry.entryId;
        if (canonicalEntryId !== wireEntry.entryId) {
          const local = await db.attendance_entries.get(wireEntry.entryId);
          if (local === undefined) continue;
          await db.attendance_entries.delete(wireEntry.entryId);
          const canonical = await db.attendance_entries.get(canonicalEntryId);
          if (canonical === undefined) {
            await db.attendance_entries.put({
              ...stripMarkers(local),
              id: canonicalEntryId,
              sheet_id: canonicalSheetId,
            });
          }
        } else {
          await db.attendance_entries
            .where(":id")
            .equals(wireEntry.entryId)
            .modify((row: MirrorRow) => {
              if (row._hlc !== undefined && row._hlc !== entry.hlc) return;
              delete row._pending;
              delete row._hlc;
            });
        }
      }
    },
  );
}

registerAckApplier(MARK_SHEET_MUTATION_TYPE, markSheetAckApplier);

/* -------------------------------------------------------------------------- *
 * Typed enqueuer — the single write path (05 §5.2)
 * -------------------------------------------------------------------------- */

/**
 * Zod-validate and enqueue one register save. `entityIds` carry the sheet id
 * AND every entry id so per-record chips and poison-chain parking track both
 * granularities (a dead-lettered save parks later saves of the same sheet).
 */
export async function enqueueMarkSheet(
  db: OfflineDb,
  args: MarkSheetArgs,
): Promise<EnqueuedMutation> {
  const parsed = MarkSheetArgsSchema.parse(args);
  return getSyncClient(db).enqueue({
    type: MARK_SHEET_MUTATION_TYPE,
    args: parsed,
    entityIds: [parsed.sheetId, ...parsed.entries.map((entry) => entry.entryId)],
  });
}
