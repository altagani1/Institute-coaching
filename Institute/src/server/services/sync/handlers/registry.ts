import type { Hlc } from "@/lib/hlc";
import type { MutationType, OutboxMutation, PushResult } from "@/lib/sync-protocol";
import type { DeviceTokenContext } from "@/server/auth/device-token";
import type { TenantTransaction } from "@/server/db/rls";
import type { TenantContext } from "@/server/db/tenant";

/**
 * Rebase-handler registry (sync-decision §5, 03 §1.3): every mutation type
 * dispatches to a NAMED handler in `src/server/services/sync/handlers/`. A
 * handler is an adapter with the same obligations as a Server Action —
 * re-verify authz against CURRENT permissions, re-run business rules against
 * current state (never a blind row write), allocate `row_version`s via
 * `stamp.ts`, and `writeAudit(..., { source: 'sync' })` — all inside the
 * per-mutation transaction the push core opened.
 *
 * Contract:
 * - Return a `PushResult` for `applied` / `held` outcomes (conflicts recorded
 *   both in `sync_conflicts` and on the result for observability).
 * - THROW `AppError` for rejections; the push core classifies deterministic
 *   codes (VAL_*, PERM_*, domain codes, terminal SYNC_*) into the
 *   dead-letter + watermark-advance path and lets transient ones (INT_*,
 *   RATE_*) abort the batch for client retry.
 * - Never open transactions: declare `serializable: true` (money paths, §5)
 *   and the push core opens the right one.
 *
 * Later stages extend the engine by calling {@link registerRebaseHandler} in
 * their own module (e.g. `handlers/fees.record-payment.ts`) — no edits here.
 * Stale `opSchema` generations are up-converted BEFORE dispatch by the
 * `upconvert/` chain (§8); a type/opSchema outside every registration
 * dead-letters as `SYNC_SUPERSEDED`.
 */

/** Everything a rebase handler may rely on besides the transaction. */
export interface SyncApplyContext {
  /** Tenant context for services/audit — role re-checked per mutation. */
  tenant: TenantContext;
  /** Verified device-JWT identity. */
  device: DeviceTokenContext;
  /** Registered `sync_devices.id` (validated against the token). */
  deviceId: string;
  /** The device's 4-char code (HLC device component, provisional numbers). */
  deviceCode: string;
  /**
   * The mutation's HLC after the one-sided future clamp (`serverNow + 5 min`,
   * §6) — the value LWW comparisons and column stamps must use.
   */
  clampedHlc: Hlc;
  /** Server wall clock at apply time (financial dates use this, §9). */
  serverNow: Date;
}

export type RebaseHandler = (
  tx: TenantTransaction,
  ctx: SyncApplyContext,
  mutation: OutboxMutation,
) => Promise<PushResult>;

export interface RebaseHandlerRegistration {
  handler: RebaseHandler;
  /**
   * `opSchema` generations this handler accepts natively (after any
   * up-conversion). Anything else → `SYNC_SUPERSEDED` dead letter (§8).
   */
  opSchemas: readonly number[];
  /** Money paths run SERIALIZABLE with retry-on-40001 (§5, 03 §5.3). */
  serializable?: boolean;
}

const registry = new Map<MutationType, RebaseHandlerRegistration>();

/** Register a handler for a mutation type. Duplicate = programming error. */
export function registerRebaseHandler(
  type: MutationType,
  registration: RebaseHandlerRegistration,
): void {
  if (registry.has(type)) {
    throw new Error(`Rebase handler already registered for '${type}'`);
  }
  registry.set(type, registration);
}

export function resolveRebaseHandler(
  type: MutationType,
): RebaseHandlerRegistration | undefined {
  return registry.get(type);
}

/** Registered types (diagnostics + tests). */
export function registeredMutationTypes(): MutationType[] {
  return [...registry.keys()];
}
