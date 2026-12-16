import {
  FEES_RECORD_PAYMENT,
  FEES_RECORD_PAYMENT_OP_SCHEMA,
  RecordPaymentArgsSchema,
} from "@/features/fees/schemas/payments";
import { applyRecordPayment } from "@/server/services/fees/payments";
import {
  assertMasterPermission,
  parseMutationArgs,
} from "@/server/services/sync/handlers/master-shared";
import {
  registerRebaseHandler,
  type RebaseHandler,
} from "@/server/services/sync/handlers/registry";

/**
 * `fees.recordPayment` — THE money rebase handler (sync-decision §5/§6,
 * 08 §1.6): the only write path for fee collections; no Server Action exists
 * (03 §10.2). Registered `serializable: true` — the ONE sanctioned
 * SERIALIZABLE case in the sync engine — so the gapless receipt allocation,
 * duplicate-window scan and invoice math run race-free under concurrent
 * pushes (retry-on-40001 in the push core's `withSerializableTenantTransaction`).
 *
 * Semantics (all inside the push core's per-mutation transaction):
 * - re-verify `fees:create` against CURRENT permissions (receptionists
 *   collect — ADR-5 row 7: C R for receptionist);
 * - re-run business rules against current state (student active, period
 *   open at capture, pinned invoice exists);
 * - duplicate suspicion → payment persisted `held`, NO receipt number, NO
 *   allocations, result `held` (G1);
 * - clean path → gapless `receipt_no`, allocation engine (pinned first,
 *   then oldest due), derived-credit remainder, `effects` for the ack;
 * - replay by client `paymentId` → stored numbers verbatim, never a second
 *   charge (the engine's `(deviceId, mutationId)` dedupe is the primary
 *   guard; this is the belt-and-braces secondary).
 */
export const feesRecordPaymentHandler: RebaseHandler = async (
  tx,
  ctx,
  mutation,
) => {
  const args = parseMutationArgs(RecordPaymentArgsSchema, mutation.args);
  assertMasterPermission(ctx.tenant.role, "fees:create");

  const outcome = await applyRecordPayment(
    tx,
    {
      tenant: ctx.tenant,
      deviceId: ctx.deviceId,
      clampedHlc: ctx.clampedHlc,
      serverNow: ctx.serverNow,
    },
    args,
  );

  switch (outcome.kind) {
    case "held":
      return {
        mutationId: mutation.mutationId,
        status: "held",
        reason: outcome.reason,
      };
    case "replayed":
      return outcome.held
        ? {
            mutationId: mutation.mutationId,
            status: "held",
            reason: outcome.reason,
          }
        : {
            mutationId: mutation.mutationId,
            status: "applied",
            effects: outcome.effects,
          };
    case "applied":
      return {
        mutationId: mutation.mutationId,
        status: "applied",
        effects: outcome.effects,
      };
  }
};

registerRebaseHandler(FEES_RECORD_PAYMENT, {
  handler: feesRecordPaymentHandler,
  opSchemas: [FEES_RECORD_PAYMENT_OP_SCHEMA],
  serializable: true,
});
