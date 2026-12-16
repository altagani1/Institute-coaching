import { MUTATION_TYPES } from "@/lib/sync-protocol";
import { masterCreateHandler } from "@/server/services/sync/handlers/master-create";
import { masterUpdateHandler } from "@/server/services/sync/handlers/master-update";
import {
  registerRebaseHandler,
  registeredMutationTypes,
  resolveRebaseHandler,
} from "@/server/services/sync/handlers/registry";

// ─── Master-table contributions (one side-effect import per module) ─────────
// Each module ships `handlers/master-tables/<module>.ts` calling
// `registerMasterTableConfig(...)` and adds exactly ONE import line here.
import "@/server/services/sync/handlers/master-tables/academic";
import "@/server/services/sync/handlers/master-tables/students";
import "@/server/services/sync/handlers/master-tables/teachers";

// ─── Named rebase-handler contributions (one side-effect import per module) ──
import "@/server/services/sync/handlers/attendance.mark-sheet";
import "@/server/services/sync/handlers/expenses.create-voucher";
import "@/server/services/sync/handlers/fees.record-payment";
import "@/server/services/sync/handlers/marks.enter-marks";
import "@/server/services/sync/handlers/students.admit";

/**
 * Handler wiring. Importing this module registers:
 *
 * 1. The generic category-M pair (`master.create`, `master.update` —
 *    sync-decision §4 M), plus every master-table contribution file above.
 * 2. Named per-type rebase handlers: a module adds
 *    `handlers/<module>.<verb>.ts` calling `registerRebaseHandler(type,
 *    { handler, opSchemas, serializable? })` and ONE import line here (e.g.
 *    `import "@/server/services/sync/handlers/fees.record-payment";`).
 *
 * The push core resolves through THIS barrel so registration is guaranteed
 * before dispatch. These import lines are the only shared-file touches on
 * the server side — each is a single line, so parallel module branches merge
 * trivially.
 */

registerRebaseHandler(MUTATION_TYPES.masterCreate, {
  handler: masterCreateHandler,
  opSchemas: [1],
});
registerRebaseHandler(MUTATION_TYPES.masterUpdate, {
  handler: masterUpdateHandler,
  opSchemas: [1],
});

export { registerRebaseHandler, registeredMutationTypes, resolveRebaseHandler };
export type {
  RebaseHandler,
  RebaseHandlerRegistration,
  SyncApplyContext,
} from "@/server/services/sync/handlers/registry";
export {
  registerMasterTableConfig,
  registeredMasterTables,
  resolveMasterTableConfig,
} from "@/server/services/sync/handlers/master-tables/registry";
export type {
  MasterFieldConfig,
  MasterTableConfig,
} from "@/server/services/sync/handlers/master-tables/registry";
