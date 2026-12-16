/**
 * Client contribution surface for feature modules — the ONE import feature
 * code needs to wire itself into the offline sync engine.
 *
 * ## How module agents contribute (the module-kit contract)
 *
 * Create `src/features/<module>/mutations.offline.ts` that, at module scope:
 *
 * 1. **Named mutation types** — `registerMutation({ type, opSchema,
 *    argsSchema, optimisticApply })` for each `<module>.<verb>` type
 *    (branded via `mutationType()` from `@/lib/sync-protocol`). The server
 *    counterpart is a rebase handler in
 *    `src/server/services/sync/handlers/<type>.ts`.
 * 2. **Master-table CRUD** — `registerMasterTable("<table>")` for tables the
 *    module writes through the generic `master.create`/`master.update` pair
 *    (already registered; do NOT register them again). The server
 *    counterpart is `registerMasterTableConfig` in
 *    `handlers/master-tables/<module>.ts`.
 * 3. **Server-computed ack effects** — `registerAckApplier(type, fn)` to
 *    hot-swap optimistic rows when the push ack carries server-assigned
 *    values (`admission_no`, `roll_no`, `receiptNo`, …). The generic
 *    `master.*` pair already has one; only register for YOUR named types.
 *
 * Then add exactly ONE side-effect import line for that file to
 * `src/offline/bootstrap-registrations.ts` — the only shared client file a
 * module touches.
 *
 * Typed enqueuers (`src/features/<module>/mutations.offline.ts` exports)
 * validate args with the module schema and submit through
 * `getSyncClient(db).enqueue({ type, args, entityIds })` — the single write
 * path even when online (05 §5.2). Always pass `entityIds`: they drive the
 * per-record sync chips and poison-chain parking.
 */

export {
  registerMutation,
  registerMasterTable,
  isMasterTableWhitelisted,
  type MutationRegistration,
  type OptimisticContext,
  type MasterCreateArgs,
  type MasterUpdateArgs,
} from "@/offline/mutation-registry";
export {
  MasterCreateArgsSchema,
  MasterUpdateArgsSchema,
  MASTER_OP_SCHEMA,
} from "@/offline/mutation-registry";
export {
  registerAckApplier,
  getSyncClient,
  type AckApplier,
  type AckedPushResult,
  type SyncClient,
} from "@/offline/sync-client";
export {
  enqueueMutation,
  type EnqueueMutationInput,
  type EnqueuedMutation,
} from "@/offline/outbox";
