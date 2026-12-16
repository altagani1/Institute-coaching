import { liveQuery } from "dexie";
import { AppError, type ErrorCode } from "@/lib/errors";
import type { Role } from "@/lib/permissions";
import {
  BootstrapResponseSchema,
  mutationType,
  PullResponseSchema,
  PushResponseSchema,
  rowVersionToBigInt,
  SequenceGapDetailsSchema,
  SYNC_ERROR_CODES,
  toRowVersionString,
  UpgradeRequiredDetailsSchema,
  WireErrorCodeSchema,
  type ControlBlock,
  type KillSwitchLevel,
  type MutationType,
  type PullResponse,
  type PushResponse,
  type PushResult,
  type UpgradeRequiredDetails,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  getSyncState,
  MIRROR_TABLE_NAMES,
  mirrorTable,
  setSyncState,
  type MirrorRow,
  type MirrorTableName,
  type OfflineDb,
  type OutboxEntry,
  type OutboxError,
} from "@/offline/db";
import {
  deviceIdentityStorageKey,
  fetchDeviceToken,
  getDeviceIdentity,
  registerDevice,
  type DeviceIdentity,
} from "@/offline/device";
import {
  clearBackoff,
  computeBackoffMs,
  deadLetter,
  enqueueMutation,
  pruneAcked,
  recoverInflight,
  requeueTransient,
  takePushBatch,
  toWireMutation,
  type EnqueueMutationInput,
  type EnqueuedMutation,
} from "@/offline/outbox";
import {
  getOfflineAccess,
  mayPushOffline,
  type OfflineAccess,
} from "@/offline/session-cache";

/**
 * The sync engine — the client push/pull runner (sync-decision §5 loop
 * semantics, §7 auth, §8 update gate; 05 §3 outbox lifecycle + triggers,
 * §6 update system).
 *
 * One {@link SyncClient} per open {@link OfflineDb}; a **Web Locks mutex**
 * (`navigator.locks.request('ierp-sync', …)`, 05 §3.2 — the spec's lock name)
 * guarantees exactly one sync RUN per origin across tabs: every tab's
 * triggers may fire, but a run only proceeds when the lock is granted
 * (`ifAvailable` — a busy lock means another tab is already doing the work).
 * Environments without Web Locks (tests, old WebViews) fall back to an
 * in-process mutex.
 *
 * ## State machine
 *
 * ```
 *            ┌────────────── trigger (online / visible / timer /
 *            ▼                enqueue-debounce / syncNow) ──────────┐
 *   idle ─ pushing ─ pulling ─┬─ idle            (success)          │
 *                             ├─ backoff         (network/5xx; exp. │
 *                             │    backoff + jitter, cap 5 min) ────┘
 *                             ├─ blocked         (426 gate; persisted flag,
 *                             │    outbox intact, new writes frozen)
 *                             ├─ unauthenticated (token refresh failed /
 *                             │    grace lapsed → capture-only banner)
 *                             └─ paused          (kill switch pause-sync /
 *                                  disable-offline; probes for all-clear)
 * ```
 *
 * Every run is **push-then-pull**. Push drains the outbox FIFO in protocol
 * batches; per-mutation results are applied (`applied`/`skipped` → ack
 * appliers + prune; `held` → prune + surface; `rejected` → dead-letter +
 * park dependents); `409 SYNC_SEQUENCE_GAP` re-anchors on the server's
 * `expected` watermark and resends. Pull loops pages until `!hasMore`,
 * applying each page + cursor in ONE Dexie transaction (crash-safe). A stale
 * `scopeVersion` drops + re-bootstraps the listed buckets; a stale `epoch`
 * wipes the whole mirror and re-bootstraps every bucket.
 */

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

export const PUSH_ENDPOINT = "/api/v1/sync/push";
export const PULL_ENDPOINT = "/api/v1/sync/pull";
export const BOOTSTRAP_ENDPOINT = "/api/v1/sync/bootstrap";

/** Cross-tab single-runner mutex name (05 §3.2). */
export const SYNC_LOCK_NAME = "ierp-sync";

/** Steady-state timer while online (sync-decision §5: "a 60 s timer"). */
export const SYNC_INTERVAL_MS = 60_000;

/** Post-enqueue debounce (05 §3.2). */
export const ENQUEUE_DEBOUNCE_MS = 5_000;

/**
 * Mutation types that bypass the post-enqueue debounce (05 §3.2:
 * "`fees.recordPayment` bypasses the debounce — cash wants the shortest
 * at-risk window"). {@link SyncClient.flushNow} is the exported immediate
 * hook the fees module calls after capture.
 */
export const DEBOUNCE_BYPASS_MUTATION_TYPES: ReadonlySet<MutationType> =
  new Set([mutationType("fees.recordPayment")]);

/** Engine retry-loop backoff cap (task spec: 5 min; outbox stores its own). */
export const ENGINE_BACKOFF_CAP_MS = 5 * 60_000;

/** Refresh the device JWT once it is within 2 min of expiry. */
export const TOKEN_REFRESH_MARGIN_MS = 2 * 60_000;

/** `min(5s · 2^attempts + jitter, 5 min)` — the engine's retry cadence. */
export function computeEngineBackoffMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  return Math.min(computeBackoffMs(attempts, random), ENGINE_BACKOFF_CAP_MS);
}

const MAX_PUSH_BATCHES_PER_RUN = 50;
const MAX_PULL_PAGES_PER_RUN = 200;
const MAX_GAP_RECOVERIES_PER_RUN = 3;
const MAX_RESETS_PER_RUN = 2;

/* -------------------------------------------------------------------------- *
 * Client-side role buckets
 * -------------------------------------------------------------------------- */

/**
 * Mirror tables the client expects populated per role (05 §2.5) — the
 * BOOTSTRAP request list for first login / epoch resets. Scopes themselves
 * are computed server-side from the session (sync-decision §5, normative);
 * this list is the client's transcription of the server's
 * `bucketTablesForRole` intersected with the Dexie mirror stores (the server
 * additionally syncs `finance_periods`, which has no mirror store in schema
 * v1 — its pull rows are skipped). A unit test pins this against
 * `src/server/services/sync/buckets.ts` so the two can never drift.
 */
export const CLIENT_ROLE_BUCKETS: Record<
  Exclude<Role, "super_admin">,
  readonly MirrorTableName[]
> = {
  admin: MIRROR_TABLE_NAMES,
  teacher: [
    "institute_settings",
    "academic_sessions",
    "classes",
    "sections",
    "batches",
    "subjects",
    "announcements",
    "announcement_targets",
    "fee_structures",
    "fee_structure_items",
    "late_fee_rules",
    "class_schedules",
    "teachers",
    "teacher_assignments",
    // Own rows since the portal stage (07 §7 profile screen).
    "teacher_qualifications",
    "salary_payslips",
    "students",
    "guardians",
    "student_phones",
    "enrollments",
    "student_subjects",
    "attendance_sheets",
    "attendance_entries",
    "grading_schemes",
    "grading_scheme_bands",
    "test_sessions",
    "tests",
    "mark_entries",
  ],
  receptionist: [
    "institute_settings",
    "academic_sessions",
    "classes",
    "sections",
    "batches",
    "subjects",
    "announcements",
    "announcement_targets",
    "fee_structures",
    "fee_structure_items",
    "late_fee_rules",
    "class_schedules",
    "students",
    "guardians",
    "student_phones",
    "enrollments",
    "student_subjects",
    "attendance_sheets",
    "attendance_entries",
    "student_fee_assignments",
    "student_discounts",
    "fee_invoices",
    "fee_invoice_items",
    "fee_payments",
    "payment_allocations",
    "payment_voids",
    "expense_categories",
    "expense_vouchers",
  ],
};

/** Bootstrap table list for a role (mirror-store intersection). */
export function clientBucketTables(
  role: Exclude<Role, "super_admin">,
): readonly MirrorTableName[] {
  return CLIENT_ROLE_BUCKETS[role];
}

const MIRROR_TABLE_SET: ReadonlySet<string> = new Set(MIRROR_TABLE_NAMES);

function isMirrorTableName(table: string): table is MirrorTableName {
  return MIRROR_TABLE_SET.has(table);
}

/**
 * Session-snapshot role → bucket role. A super_admin session never syncs
 * (the server rejects it upstream); the admin fallback keeps the type total.
 */
function bucketRoleOf(role: Role): Exclude<Role, "super_admin"> {
  return role === "super_admin" ? "admin" : role;
}

/* -------------------------------------------------------------------------- *
 * Ack (effects) appliers
 * -------------------------------------------------------------------------- */

/** An `applied`/`skipped` push result (the ack-applier input). */
export type AckedPushResult = Extract<
  PushResult,
  { status: "applied" | "skipped" }
>;

/**
 * Applies a push ack to the mirror: clear `_pending` markers and fold
 * server-assigned `effects` into the optimistic rows (e.g. the fees module
 * hot-swaps `effects.receiptNo` into the payment row so the printed
 * provisional number updates the moment the ack lands — 05 §4.5). The pull
 * that follows in the same run replaces rows with canonical images anyway;
 * appliers exist for the ack-lost/pull-failed window and for
 * immediately-visible effects.
 */
export type AckApplier = (
  db: OfflineDb,
  entry: OutboxEntry,
  result: AckedPushResult,
) => Promise<void> | void;

const ackAppliers = new Map<MutationType, AckApplier>();

/** Register the ack applier for a mutation type (one per type). */
export function registerAckApplier(
  type: MutationType,
  applier: AckApplier,
): void {
  if (ackAppliers.has(type)) {
    throw new AppError(
      "SYNC_ACK_APPLIER_TAKEN",
      `An ack applier for '${type}' is already registered.`,
      500,
    );
  }
  ackAppliers.set(type, applier);
}

export function getAckApplier(type: MutationType): AckApplier | undefined {
  return ackAppliers.get(type);
}

/**
 * Default applier for the generic `master.create`/`master.update` pair:
 * drop the `_pending`/`_hlc` markers on the touched row, but only when the
 * row's `_hlc` still matches this mutation's HLC — a newer local edit has
 * re-marked the row and its own ack will clear it.
 */
async function masterAckApplier(
  db: OfflineDb,
  entry: OutboxEntry,
): Promise<void> {
  const args = entry.args as { table?: unknown; id?: unknown; row?: unknown };
  const table = typeof args.table === "string" ? args.table : undefined;
  const row = args.row as { id?: unknown } | undefined;
  const id =
    typeof args.id === "string"
      ? args.id
      : typeof row?.id === "string"
        ? row.id
        : undefined;
  if (table === undefined || id === undefined || !isMirrorTableName(table)) {
    return;
  }
  await mirrorTable(db, table)
    .where(":id")
    .equals(id)
    .modify((mirrorRow: MirrorRow) => {
      if (mirrorRow._hlc !== undefined && mirrorRow._hlc !== entry.hlc) return;
      delete mirrorRow._pending;
      delete mirrorRow._hlc;
    });
}

registerAckApplier(mutationType("master.create"), masterAckApplier);
registerAckApplier(mutationType("master.update"), masterAckApplier);

/* -------------------------------------------------------------------------- *
 * Engine types
 * -------------------------------------------------------------------------- */

export type SyncEngineState =
  | "idle"
  | "pushing"
  | "pulling"
  | "backoff"
  | "blocked"
  | "unauthenticated"
  | "paused";

export interface SyncEngineSnapshot {
  state: SyncEngineState;
  /** Best-effort connectivity (navigator.onLine + last fetch outcome). */
  online: boolean;
  /** Instant of the last fully successful push+pull run. */
  lastSyncAt: string | undefined;
  /** Next scheduled retry while in `backoff`. */
  nextAttemptAt: string | undefined;
  /** Consecutive transient-failure count driving the backoff curve. */
  attempts: number;
  killSwitch: KillSwitchLevel;
  killSwitchMessage: string | undefined;
  /** The persisted 426 gate while `blocked`. */
  upgrade: UpgradeRequiredDetails | undefined;
  /** Offline-auth mode from the session snapshot (05 §7). */
  accessMode: "unknown" | "none" | "full" | "capture-only";
  /** Last transport-level failure (forensic; per-item errors live in Dexie). */
  lastError: { code: string; message: string } | undefined;
}

export type SyncRunResult =
  | { status: "synced"; pushed: number; pulledPages: number }
  | {
      status: "skipped";
      reason:
        | "busy"
        | "stopped"
        | "no-session"
        | "capture-only"
        | "paused"
        | "not-registered";
    }
  | { status: "blocked"; upgrade: UpgradeRequiredDetails }
  | { status: "backoff"; nextAttemptAt: string }
  | { status: "unauthenticated" }
  | { status: "revoked" };

export type SyncClientEvent =
  | { type: "run-complete"; result: SyncRunResult }
  | { type: "held"; mutationId: number; reason: string; entityIds: string[] }
  | { type: "rejected"; mutationId: number; error: OutboxError }
  | { type: "gap-recovered"; expected: number }
  | { type: "revoked" };

/** Minimal Web Locks surface (injectable; absent in some environments). */
export interface SyncLockManager {
  request<T>(
    name: string,
    options: { ifAvailable: boolean },
    /** `lock` is `null` when `ifAvailable` could not grant it. */
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

/** Minimal event-target surface for trigger wiring (window/document). */
export interface SyncEventTarget {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface SyncClientOptions {
  /** App build id (= `SW_BUILD`); every sync request carries it (§8). */
  clientBuild?: string;
  /** Platform descriptor sent at device registration. */
  platform?: string;
  fetchImpl?: typeof fetch;
  /** `null` disables cross-tab locking (in-process mutex only). */
  locks?: SyncLockManager | null;
  /** 'online'/'offline' event source; `null` disables. Default: `window`. */
  connectivityTarget?: SyncEventTarget | null;
  /** 'visibilitychange' source; `null` disables. Default: `document`. */
  visibilityTarget?: SyncEventTarget | null;
  isOnline?: () => boolean;
  isVisible?: () => boolean;
  intervalMs?: number;
  debounceMs?: number;
  onEvent?: (event: SyncClientEvent) => void;
  now?: () => number;
  random?: () => number;
}

/* -------------------------------------------------------------------------- *
 * Internals
 * -------------------------------------------------------------------------- */

/** Client build id. Stage H's SW build script injects the real `SW_BUILD`. */
export const CLIENT_BUILD: string =
  process.env.NEXT_PUBLIC_CLIENT_BUILD ?? "dev";

/** Platform descriptor for register-device (05 §1.2 install-state metadata). */
export function detectPlatform(): string {
  if (typeof navigator === "undefined") return "unknown";
  try {
    const standalone =
      typeof matchMedia !== "undefined" &&
      matchMedia("(display-mode: standalone)").matches;
    return standalone ? "web-installed" : "web";
  } catch {
    return "web";
  }
}

function envelopeCode(payload: unknown): ErrorCode | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const error = (payload as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  const parsed = WireErrorCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : undefined;
}

function envelopeToAppError(
  payload: unknown,
  status: number,
  path: string,
): AppError {
  const code = envelopeCode(payload);
  if (code !== undefined) {
    const error = (payload as { error: { message?: unknown; details?: unknown } })
      .error;
    return new AppError(
      code,
      typeof error.message === "string"
        ? error.message
        : `Sync request to ${path} failed.`,
      status,
      { details: error.details },
    );
  }
  return new AppError(
    "SYNC_HTTP_ERROR",
    `Sync request to ${path} failed with status ${status}.`,
    status,
  );
}

function toOutboxError(error: unknown): OutboxError {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  return {
    code: "INT_NETWORK",
    message: error instanceof Error ? error.message : "Network request failed",
  };
}

type FailureKind = "upgrade" | "revoked" | "auth" | "transient";

function classifyFailure(error: unknown): FailureKind {
  if (error instanceof AppError) {
    if (error.code === SYNC_ERROR_CODES.UPGRADE_REQUIRED) return "upgrade";
    if (error.code === SYNC_ERROR_CODES.DEVICE_REVOKED) return "revoked";
    if (
      error.code.startsWith("AUTH_") ||
      error.status === 401 ||
      error.status === 403
    ) {
      return "auth";
    }
  }
  return "transient";
}

function upgradeDetailsFrom(error: AppError): UpgradeRequiredDetails {
  const parsed = UpgradeRequiredDetailsSchema.safeParse(error.details);
  // Unparsable details: freeze pessimistically one generation ahead.
  return parsed.success
    ? parsed.data
    : { minSchemaVersion: CLIENT_SCHEMA_VERSION + 1 };
}

/** `true` when the client satisfies a persisted upgrade gate. */
function satisfiesUpgrade(
  details: UpgradeRequiredDetails,
  clientBuild: string,
): boolean {
  return (
    CLIENT_SCHEMA_VERSION >= details.minSchemaVersion &&
    (details.minClientBuild === undefined ||
      clientBuild >= details.minClientBuild)
  );
}

/* -------------------------------------------------------------------------- *
 * SyncClient
 * -------------------------------------------------------------------------- */

export class SyncClient {
  private readonly db: OfflineDb;
  private readonly clientBuild: string;
  private readonly platform: string;
  private readonly fetchImpl: typeof fetch;
  private readonly locks: SyncLockManager | undefined;
  private readonly connectivityTarget: SyncEventTarget | undefined;
  private readonly visibilityTarget: SyncEventTarget | undefined;
  private readonly isOnlineFn: () => boolean;
  private readonly isVisibleFn: () => boolean;
  private readonly intervalMs: number;
  private readonly debounceMs: number;
  private readonly onEvent: ((event: SyncClientEvent) => void) | undefined;
  private readonly now: () => number;
  private readonly random: () => number;

  private snapshot: SyncEngineSnapshot;
  private readonly listeners = new Set<() => void>();

  private started = false;
  private disposed = false;
  private runActive = false;
  private attempts = 0;
  private token: { value: string; expiresAt: number } | undefined;
  private identity: DeviceIdentity | undefined;

  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private backoffTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSub: { unsubscribe(): void } | undefined;
  private lastPendingCount: number | undefined;

  private readonly onOnline = (): void => {
    this.patchSnapshot({ online: true });
    void this.syncNow();
  };
  private readonly onOffline = (): void => {
    this.patchSnapshot({ online: false });
  };
  private readonly onVisibility = (): void => {
    if (this.isVisibleFn()) void this.syncNow();
  };

  constructor(db: OfflineDb, options: SyncClientOptions = {}) {
    this.db = db;
    this.clientBuild = options.clientBuild ?? CLIENT_BUILD;
    this.platform = options.platform ?? detectPlatform();
    this.fetchImpl =
      options.fetchImpl ??
      ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.locks =
      options.locks === null
        ? undefined
        : (options.locks ??
          (typeof navigator !== "undefined" && "locks" in navigator
            ? navigator.locks
            : undefined));
    this.connectivityTarget =
      options.connectivityTarget === null
        ? undefined
        : (options.connectivityTarget ??
          (typeof window !== "undefined" ? window : undefined));
    this.visibilityTarget =
      options.visibilityTarget === null
        ? undefined
        : (options.visibilityTarget ??
          (typeof document !== "undefined" ? document : undefined));
    this.isOnlineFn =
      options.isOnline ??
      (() =>
        typeof navigator === "undefined" ? true : navigator.onLine !== false);
    this.isVisibleFn =
      options.isVisible ??
      (() =>
        typeof document === "undefined" ||
        document.visibilityState === "visible");
    this.intervalMs = options.intervalMs ?? SYNC_INTERVAL_MS;
    this.debounceMs = options.debounceMs ?? ENQUEUE_DEBOUNCE_MS;
    this.onEvent = options.onEvent;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;

    this.snapshot = {
      state: "idle",
      online: this.isOnlineFn(),
      lastSyncAt: undefined,
      nextAttemptAt: undefined,
      attempts: 0,
      killSwitch: "none",
      killSwitchMessage: undefined,
      upgrade: undefined,
      accessMode: "unknown",
      lastError: undefined,
    };
  }

  /* ------------------------------ lifecycle ------------------------------ */

  /**
   * Wire triggers and kick the boot run. No-ops on the server (no window ⇒
   * no triggers were injected and no DOM exists; the provider only mounts
   * the engine client-side anyway).
   */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;

    this.connectivityTarget?.addEventListener("online", this.onOnline);
    this.connectivityTarget?.addEventListener("offline", this.onOffline);
    this.visibilityTarget?.addEventListener(
      "visibilitychange",
      this.onVisibility,
    );

    this.intervalTimer = setInterval(() => {
      // Backoff owns the retry cadence; the steady-state timer stays out of
      // its way (05 §3.3 — backoff protects the server, not the user).
      if (this.snapshot.state === "backoff") return;
      void this.runOnce("interval");
    }, this.intervalMs);

    // Post-enqueue trigger, cross-tab included: any growth of the pending
    // set schedules a debounced run. (Payment-class writes additionally call
    // flushNow()/notifyEnqueued() for the immediate path.)
    this.pendingSub = liveQuery(() =>
      this.db.outbox.where("status").equals("pending").count(),
    ).subscribe({
      next: (count: number) => {
        if (
          this.lastPendingCount !== undefined &&
          count > this.lastPendingCount &&
          !this.runActive &&
          this.snapshot.state !== "backoff"
        ) {
          this.scheduleDebounced();
        }
        this.lastPendingCount = count;
      },
      error: () => undefined,
    });

    void this.runOnce("boot");
  }

  /** Detach all triggers and timers. The instance can be `start()`ed again. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.connectivityTarget?.removeEventListener("online", this.onOnline);
    this.connectivityTarget?.removeEventListener("offline", this.onOffline);
    this.visibilityTarget?.removeEventListener(
      "visibilitychange",
      this.onVisibility,
    );
    if (this.intervalTimer !== undefined) clearInterval(this.intervalTimer);
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer);
    if (this.backoffTimer !== undefined) clearTimeout(this.backoffTimer);
    this.intervalTimer = undefined;
    this.debounceTimer = undefined;
    this.backoffTimer = undefined;
    this.pendingSub?.unsubscribe();
    this.pendingSub = undefined;
    this.lastPendingCount = undefined;
  }

  /** Permanently stop (used by the provider singleton map on scope change). */
  dispose(): void {
    this.stop();
    this.disposed = true;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /* ------------------------------- surface ------------------------------- */

  getSnapshot = (): SyncEngineSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Manual trigger-class run: resets backoff and syncs immediately. */
  async syncNow(): Promise<SyncRunResult> {
    this.attempts = 0;
    this.cancelBackoffTimer();
    await clearBackoff(this.db).catch(() => undefined);
    return this.runOnce("manual");
  }

  /**
   * Immediate flush — the payment-class hook (05 §3.2). Identical to
   * {@link syncNow}; exported under its spec name so the fees module's
   * intent is explicit at call sites.
   */
  flushNow(): Promise<SyncRunResult> {
    return this.syncNow();
  }

  /**
   * Post-enqueue trigger: debounce 5 s, except payment-class types which
   * flush immediately (05 §3.2).
   */
  notifyEnqueued(type: MutationType): void {
    if (DEBOUNCE_BYPASS_MUTATION_TYPES.has(type)) {
      void this.flushNow();
      return;
    }
    this.scheduleDebounced();
  }

  /**
   * Convenience single write path (05 §5.2): enqueue through the outbox and
   * schedule the push. Feature mutation hooks call this instead of wiring
   * `enqueueMutation` + `notifyEnqueued` by hand.
   */
  async enqueue<Args = unknown>(
    input: EnqueueMutationInput<Args>,
  ): Promise<EnqueuedMutation> {
    const enqueued = await enqueueMutation(this.db, input);
    this.notifyEnqueued(input.type);
    return enqueued;
  }

  /* --------------------------- snapshot plumbing ------------------------- */

  private patchSnapshot(patch: Partial<SyncEngineSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private emit(event: SyncClientEvent): void {
    this.onEvent?.(event);
  }

  private scheduleDebounced(): void {
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.syncNow();
    }, this.debounceMs);
  }

  private cancelBackoffTimer(): void {
    if (this.backoffTimer !== undefined) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = undefined;
    }
    if (this.snapshot.nextAttemptAt !== undefined) {
      this.patchSnapshot({ nextAttemptAt: undefined });
    }
  }

  /* ------------------------------ run driver ----------------------------- */

  private async withRunLock<T>(
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    if (this.runActive) return undefined;
    if (this.locks === undefined) {
      this.runActive = true;
      try {
        return await fn();
      } finally {
        this.runActive = false;
      }
    }
    return this.locks.request(
      SYNC_LOCK_NAME,
      { ifAvailable: true },
      async (lock) => {
        if (lock === null) return undefined;
        this.runActive = true;
        try {
          return await fn();
        } finally {
          this.runActive = false;
        }
      },
    );
  }

  private async runOnce(reason: string): Promise<SyncRunResult> {
    if (this.disposed) return { status: "skipped", reason: "stopped" };
    const result = await this.withRunLock(() => this.runGuarded(reason));
    const final: SyncRunResult = result ?? {
      status: "skipped",
      reason: "busy",
    };
    if (final.status !== "skipped" || final.reason !== "busy") {
      this.emit({ type: "run-complete", result: final });
    }
    return final;
  }

  private async runGuarded(_reason: string): Promise<SyncRunResult> {
    try {
      return await this.runPhases();
    } catch (error) {
      switch (classifyFailure(error)) {
        case "upgrade":
          return this.enterBlocked(upgradeDetailsFrom(error as AppError));
        case "revoked":
          return this.enterRevoked();
        case "auth": {
          await recoverInflight(this.db).catch(() => undefined);
          const failure = toOutboxError(error);
          this.patchSnapshot({
            state: "unauthenticated",
            lastError: { code: failure.code, message: failure.message },
          });
          return { status: "unauthenticated" };
        }
        case "transient":
          return this.enterBackoff(error);
      }
    }
  }

  private async runPhases(): Promise<SyncRunResult> {
    // 0. Offline-auth gate (05 §7): pushes require a full-grace session.
    const access = await getOfflineAccess(this.db, this.now);
    this.patchSnapshot({ accessMode: access.mode });
    if (access.mode === "none") {
      this.patchSnapshot({ state: "unauthenticated" });
      return { status: "skipped", reason: "no-session" };
    }
    if (!mayPushOffline(access)) {
      // Capture-only (G3): fee/attendance capture still queues behind the
      // re-login banner; the queue pushes after re-auth.
      this.patchSnapshot({ state: "unauthenticated" });
      return { status: "skipped", reason: "capture-only" };
    }

    // 1. Persisted 426 gate (§8) — evaluated at boot and on every run.
    const persistedUpgrade = await getSyncState(this.db, "upgradeRequired");
    if (persistedUpgrade !== undefined) {
      if (!satisfiesUpgrade(persistedUpgrade, this.clientBuild)) {
        this.patchSnapshot({ state: "blocked", upgrade: persistedUpgrade });
        return { status: "blocked", upgrade: persistedUpgrade };
      }
      // Updated client: lift the freeze, then push the frozen queue below.
      await this.db.sync_state.delete("upgradeRequired");
      this.patchSnapshot({ upgrade: undefined });
    }

    // 2. Device identity — register on first online run (05 §7 flow).
    //    (Before the kill-switch probe: the probe itself needs a deviceId.)
    const registered = await this.ensureIdentity(access);
    if (!registered) return { status: "skipped", reason: "not-registered" };

    // 3. Kill switch (05 §6.4): while paused, probe for the all-clear
    //    instead of running the loops (the lever must be releasable).
    const persistedKillSwitch = await getSyncState(this.db, "killSwitch");
    this.patchSnapshot({
      killSwitch: persistedKillSwitch?.level ?? "none",
      killSwitchMessage: persistedKillSwitch?.message,
    });
    if (
      persistedKillSwitch !== undefined &&
      persistedKillSwitch.level !== "none" &&
      persistedKillSwitch.level !== "freeze-writes"
    ) {
      const lifted = await this.probeControl();
      if (!lifted) {
        this.patchSnapshot({ state: "paused" });
        return { status: "skipped", reason: "paused" };
      }
    }

    // 4. Resume any interrupted bucket reset BEFORE the loops (crash-safe).
    await this.bootstrapPendingBuckets();

    // 5. Crash recovery: inflight entries from a dead runner resend blindly
    //    (dedupe returns stored results — sync-decision §9).
    await recoverInflight(this.db);

    // 6. Push then pull.
    this.patchSnapshot({ state: "pushing", lastError: undefined });
    const push = await this.runPushLoop();
    let pulledPages = 0;
    if (push.control !== "pause") {
      this.patchSnapshot({ state: "pulling" });
      const pull = await this.runPullLoop(access);
      pulledPages = pull.pages;
      if (pull.control === "pause") {
        this.patchSnapshot({ state: "paused" });
        return { status: "skipped", reason: "paused" };
      }
    } else {
      this.patchSnapshot({ state: "paused" });
      return { status: "skipped", reason: "paused" };
    }

    // 7. Success bookkeeping.
    const lastSyncAt = new Date(this.now()).toISOString();
    await setSyncState(this.db, "lastSyncAt", lastSyncAt);
    this.attempts = 0;
    this.patchSnapshot({
      state: "idle",
      online: true,
      lastSyncAt,
      nextAttemptAt: undefined,
      attempts: 0,
    });
    return { status: "synced", pushed: push.pushed, pulledPages };
  }

  /* ------------------------------ failure paths -------------------------- */

  private async enterBlocked(
    details: UpgradeRequiredDetails,
  ): Promise<SyncRunResult> {
    await setSyncState(this.db, "upgradeRequired", details);
    // Outbox intact: inflight entries return to pending and wait for the
    // post-update push (§8: freeze NEW writes, keep the queue).
    await recoverInflight(this.db).catch(() => undefined);
    this.patchSnapshot({ state: "blocked", upgrade: details });
    return { status: "blocked", upgrade: details };
  }

  private async enterRevoked(): Promise<SyncRunResult> {
    // sync-decision §7: revocation is the remote wipe — purge local data.
    this.stop();
    try {
      localStorage.removeItem(deviceIdentityStorageKey(this.db.name));
    } catch {
      // No localStorage in this environment — nothing to purge there.
    }
    await this.db.delete().catch(() => undefined);
    this.token = undefined;
    this.identity = undefined;
    this.patchSnapshot({ state: "unauthenticated", accessMode: "none" });
    this.emit({ type: "revoked" });
    return { status: "revoked" };
  }

  private async enterBackoff(error: unknown): Promise<SyncRunResult> {
    const failure = toOutboxError(error);
    // Head-of-queue backoff for non-engine flows (05 §3.3); the engine's own
    // timer below is the actual retry cadence (cap 5 min).
    await requeueTransient(this.db, {
      error: failure,
      now: this.now,
      random: this.random,
    }).catch(() => undefined);

    const delay = computeEngineBackoffMs(this.attempts, this.random);
    this.attempts += 1;
    const nextAttemptAt = new Date(this.now() + delay).toISOString();
    const offline =
      failure.code === "INT_NETWORK" ? { online: false } : {};
    this.patchSnapshot({
      state: "backoff",
      nextAttemptAt,
      attempts: this.attempts,
      lastError: { code: failure.code, message: failure.message },
      ...offline,
    });
    if (this.backoffTimer !== undefined) clearTimeout(this.backoffTimer);
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = undefined;
      void (async () => {
        await clearBackoff(this.db).catch(() => undefined);
        await this.runOnce("backoff-retry");
      })();
    }, delay);
    return { status: "backoff", nextAttemptAt };
  }

  /* ------------------------------ identity/auth -------------------------- */

  private async ensureIdentity(access: OfflineAccess): Promise<boolean> {
    if (this.identity !== undefined) return true;
    const existing = await getDeviceIdentity(this.db);
    if (existing !== undefined) {
      this.identity = existing;
      return true;
    }
    // First online run on this device: register + queue the full bootstrap
    // (sync-decision §5; 05 §7 registration flow). Throws offline → backoff.
    this.identity = await registerDevice(this.db, {
      platform: this.platform,
      clientBuild: this.clientBuild,
      fetchImpl: this.fetchImpl,
    });
    if (access.mode !== "none") {
      await setSyncState(this.db, "pendingResetBuckets", [
        ...clientBucketTables(bucketRoleOf(access.session.role)),
      ]);
    }
    return true;
  }

  private async ensureToken(force: boolean): Promise<string> {
    if (
      !force &&
      this.token !== undefined &&
      this.token.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()
    ) {
      return this.token.value;
    }
    const token = await fetchDeviceToken(
      this.fetchImpl,
      this.identity?.deviceId,
    );
    this.token = {
      value: token.token,
      expiresAt: Date.parse(token.expiresAt),
    };
    return token.token;
  }

  /* -------------------------------- HTTP --------------------------------- */

  private async post<T>(
    path: string,
    body: Record<string, unknown>,
    parse: (payload: unknown) => T,
  ): Promise<T> {
    let token = await this.ensureToken(false);
    let response = await this.fetchImpl(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    if (response.status === 401) {
      const payload = await safeJson(response);
      const code = envelopeCode(payload);
      if (code === SYNC_ERROR_CODES.DEVICE_REVOKED) {
        throw envelopeToAppError(payload, 401, path);
      }
      // Expired/invalid device JWT: refresh ONCE, then re-attempt. A failing
      // refresh (or a second 401) surfaces as `unauthenticated`.
      token = await this.ensureToken(true);
      response = await this.fetchImpl(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        const retryPayload = await safeJson(response);
        const retryCode = envelopeCode(retryPayload);
        if (retryCode === SYNC_ERROR_CODES.DEVICE_REVOKED) {
          throw envelopeToAppError(retryPayload, 401, path);
        }
        throw new AppError(
          "SYNC_AUTH_REQUIRED",
          "Device authentication failed after a token refresh — sign in again.",
          401,
        );
      }
    }
    const payload = await safeJson(response);
    if (!response.ok) {
      throw envelopeToAppError(payload, response.status, path);
    }
    return parse(payload);
  }

  private requestBase(): Record<string, unknown> {
    return {
      deviceId: this.identity?.deviceId,
      schemaVersion: CLIENT_SCHEMA_VERSION,
      clientBuild: this.clientBuild,
    };
  }

  /* -------------------------------- control ------------------------------ */

  /**
   * Persist the response control block. Returns `'pause'` when the loops
   * must stop after this response (05 §6.4 `pause-sync`/`disable-offline`;
   * `freeze-writes` blocks enqueues but sync continues to drain the queue).
   */
  private async handleControl(
    control: ControlBlock,
  ): Promise<"continue" | "pause"> {
    await setSyncState(this.db, "killSwitch", {
      level: control.killSwitch,
      ...(control.message === undefined ? {} : { message: control.message }),
    });
    this.patchSnapshot({
      killSwitch: control.killSwitch,
      killSwitchMessage: control.message,
    });
    return control.killSwitch === "pause-sync" ||
      control.killSwitch === "disable-offline"
      ? "pause"
      : "continue";
  }

  /** Paused probe: a 1-row pull read ONLY for its control block + gate. */
  private async probeControl(): Promise<boolean> {
    const cursor =
      (await getSyncState(this.db, "cursor")) ?? toRowVersionString(0n);
    const response = await this.post(
      PULL_ENDPOINT,
      {
        ...this.requestBase(),
        cursor,
        scopeVersion: (await getSyncState(this.db, "scopeVersion")) ?? 1,
        epoch: (await getSyncState(this.db, "epoch")) ?? 1,
        limit: 1,
      },
      (payload) => PullResponseSchema.parse(payload),
    );
    return (await this.handleControl(response.control)) === "continue";
  }

  /** Response-carried version gate (05 §6.2: evaluated on EVERY response). */
  private assertResponseGate(
    minSchemaVersion: number,
    minClientBuild: string,
  ): void {
    if (
      CLIENT_SCHEMA_VERSION >= minSchemaVersion &&
      this.clientBuild >= minClientBuild
    ) {
      return;
    }
    const details: UpgradeRequiredDetails = {
      minSchemaVersion,
      ...(minClientBuild === "0" ? {} : { minClientBuild }),
    };
    throw new AppError(
      SYNC_ERROR_CODES.UPGRADE_REQUIRED,
      "This app version is below the server's minimum — update to resume sync.",
      426,
      { details },
    );
  }

  /* --------------------------------- push -------------------------------- */

  private async runPushLoop(): Promise<{
    pushed: number;
    control: "continue" | "pause";
  }> {
    let pushed = 0;
    let gapRecoveries = 0;
    for (let i = 0; i < MAX_PUSH_BATCHES_PER_RUN; i += 1) {
      const batch = await takePushBatch(this.db, { now: this.now });
      if (batch.length === 0) return { pushed, control: "continue" };

      let response: PushResponse;
      try {
        response = await this.post(
          PUSH_ENDPOINT,
          {
            ...this.requestBase(),
            mutations: batch.map((entry) => toWireMutation(entry)),
          },
          (payload) => PushResponseSchema.parse(payload),
        );
      } catch (error) {
        if (
          error instanceof AppError &&
          error.code === SYNC_ERROR_CODES.SEQUENCE_GAP &&
          gapRecoveries < MAX_GAP_RECOVERIES_PER_RUN
        ) {
          const details = SequenceGapDetailsSchema.safeParse(error.details);
          if (details.success) {
            // Re-anchor on the server watermark: everything below `expected`
            // is already applied server-side (acks were lost) — prune it and
            // resend from `expected` (sync-decision §5/§9).
            gapRecoveries += 1;
            await recoverInflight(this.db);
            await pruneAcked(this.db, details.data.expected - 1);
            this.emit({
              type: "gap-recovered",
              expected: details.data.expected,
            });
            continue;
          }
        }
        throw error;
      }

      await this.applyPushResults(batch, response);
      pushed += batch.length;
      this.assertResponseGate(
        response.minSchemaVersion,
        response.minClientBuild,
      );
      const control = await this.handleControl(response.control);
      if (control === "pause") return { pushed, control };
    }
    return { pushed, control: "continue" };
  }

  private async applyPushResults(
    batch: readonly OutboxEntry[],
    response: PushResponse,
  ): Promise<void> {
    const byId = new Map(batch.map((entry) => [entry.mutationId, entry]));
    for (const result of response.results) {
      const entry = byId.get(result.mutationId);
      switch (result.status) {
        case "applied":
        case "skipped": {
          if (entry !== undefined) {
            const applier = ackAppliers.get(entry.type);
            if (applier !== undefined) {
              await applier(this.db, entry, result);
            }
          }
          break;
        }
        case "held": {
          // G1: delivered — the watermark prunes it below; the mirror row
          // arrives via pull with status 'held' and drives the record badge.
          this.emit({
            type: "held",
            mutationId: result.mutationId,
            reason: result.reason,
            entityIds: entry === undefined ? [] : [...entry.entityIds],
          });
          break;
        }
        case "rejected": {
          if (entry !== undefined) {
            const error: OutboxError = {
              code: result.error.code,
              message: result.error.message,
              ...(result.error.details === undefined
                ? {}
                : { details: result.error.details }),
            };
            await deadLetter(this.db, result.mutationId, error, this.now);
            this.emit({
              type: "rejected",
              mutationId: result.mutationId,
              error,
            });
          }
          break;
        }
      }
    }
    // Everything at or below the watermark is delivered (applied/skipped/
    // held); rejected entries were dead-lettered above and live on in
    // outbox_dead with their full payloads.
    await pruneAcked(this.db, response.lastMutationId);
    // Defensive: batch entries the server did not reach stay queued.
    await recoverInflight(this.db);
  }

  /* --------------------------------- pull -------------------------------- */

  private async runPullLoop(
    access: OfflineAccess,
  ): Promise<{ pages: number; control: "continue" | "pause" }> {
    let pages = 0;
    let resets = 0;
    for (let i = 0; i < MAX_PULL_PAGES_PER_RUN; i += 1) {
      const cursor =
        (await getSyncState(this.db, "cursor")) ?? toRowVersionString(0n);
      const scopeVersion = (await getSyncState(this.db, "scopeVersion")) ?? 1;
      const epoch = (await getSyncState(this.db, "epoch")) ?? 1;

      const response = await this.post(
        PULL_ENDPOINT,
        { ...this.requestBase(), cursor, scopeVersion, epoch },
        (payload) => PullResponseSchema.parse(payload),
      );
      const control = await this.handleControl(response.control);

      const epochReset = response.epoch > epoch;
      const scopeReset =
        !epochReset &&
        (response.scopeVersion > scopeVersion ||
          response.resetBuckets.length > 0);

      if (epochReset || scopeReset) {
        if (resets >= MAX_RESETS_PER_RUN) {
          throw new AppError(
            "SYNC_RESET_LOOP",
            "Sync reset loop detected — the server keeps demanding resets.",
            508,
          );
        }
        resets += 1;
        if (epochReset) {
          await this.fullReset(access, response);
        } else {
          await this.scopedReset(response);
        }
        await this.bootstrapPendingBuckets();
        if (control === "pause") return { pages, control };
        continue; // resume delta pulls on the fresh scope/epoch
      }

      await this.applyPullPage(response);
      await pruneAcked(this.db, response.lastMutationId);
      pages += 1;
      if (control === "pause") return { pages, control };
      if (!response.hasMore) return { pages, control: "continue" };
    }
    return { pages, control: "continue" };
  }

  /**
   * Apply one pull page + cursor in ONE Dexie transaction (sync-decision §5:
   * crash-safe resumption). Rows upsert VERBATIM — full snake_case images,
   * tombstones included (`deleted_at` rows stay in the mirror; screens
   * filter). Own writes come back canonical, replacing `_pending` rows
   * wholesale. Tables without a mirror store (schema drift ahead of the
   * client) are skipped — the 426 gate governs real incompatibilities.
   */
  private async applyPullPage(response: PullResponse): Promise<void> {
    const tables = Object.keys(response.changes).filter(isMirrorTableName);
    const handles = tables.map((table) => mirrorTable(this.db, table));
    await this.db.transaction(
      "rw",
      [...handles, this.db.sync_state],
      async () => {
        for (const table of tables) {
          const rows = response.changes[table];
          if (rows === undefined || rows.length === 0) continue;
          await mirrorTable(this.db, table).bulkPut(rows);
        }
        await setSyncState(this.db, "cursor", response.cursor);
        await setSyncState(this.db, "scopeVersion", response.scopeVersion);
        await setSyncState(this.db, "epoch", response.epoch);
      },
    );
  }

  /* ------------------------- resets and bootstrap ------------------------ */

  /** Epoch bump: wipe the WHOLE mirror, re-bootstrap every role bucket. */
  private async fullReset(
    access: OfflineAccess,
    response: PullResponse,
  ): Promise<void> {
    const role =
      access.mode === "none" ? "admin" : bucketRoleOf(access.session.role);
    const buckets = clientBucketTables(role);
    const handles = MIRROR_TABLE_NAMES.map((table) =>
      mirrorTable(this.db, table),
    );
    await this.db.transaction(
      "rw",
      [...handles, this.db.sync_state],
      async () => {
        for (const table of MIRROR_TABLE_NAMES) {
          await mirrorTable(this.db, table).clear();
        }
        await setSyncState(this.db, "pendingResetBuckets", [...buckets]);
        await setSyncState(this.db, "cursor", toRowVersionString(0n));
        await setSyncState(this.db, "scopeVersion", response.scopeVersion);
        await setSyncState(this.db, "epoch", response.epoch);
      },
    );
  }

  /**
   * Scope bump: queue ONLY the listed buckets for drop + re-bootstrap
   * (05 §2.5). The cursor is kept — un-reset tables have consumed deltas up
   * to it, and the bootstrap snapshot supersedes anything the reset tables
   * missed. Tables without a mirror store are ignored.
   */
  private async scopedReset(response: PullResponse): Promise<void> {
    const buckets = response.resetBuckets.filter(isMirrorTableName);
    await this.db.transaction("rw", this.db.sync_state, async () => {
      const existing =
        (await getSyncState(this.db, "pendingResetBuckets")) ?? [];
      const merged = [...new Set([...existing, ...buckets])];
      await setSyncState(this.db, "pendingResetBuckets", merged);
      await setSyncState(this.db, "scopeVersion", response.scopeVersion);
      await setSyncState(this.db, "epoch", response.epoch);
    });
  }

  /**
   * Drain `sync_state.pendingResetBuckets`: for each table, page through
   * `POST /bootstrap`; the table is cleared in the same transaction as its
   * FIRST page (reads serve old data until the swap starts) and removed from
   * the pending list only when fully loaded — a crash resumes exactly here
   * on the next run. If the cursor is still `"0"` (fresh registration or
   * epoch wipe) it advances to the earliest `startCursor` seen, from which
   * delta pulls repair anything that moved mid-snapshot.
   */
  private async bootstrapPendingBuckets(): Promise<void> {
    let pending = (await getSyncState(this.db, "pendingResetBuckets")) ?? [];
    if (pending.length === 0) return;
    let minStart: bigint | undefined;

    for (const table of [...pending]) {
      if (!isMirrorTableName(table)) {
        pending = pending.filter((t) => t !== table);
        await setSyncState(this.db, "pendingResetBuckets", pending);
        continue;
      }
      for (let page = 0; ; page += 1) {
        const response = await this.post(
          BOOTSTRAP_ENDPOINT,
          { ...this.requestBase(), table, page },
          (payload) => BootstrapResponseSchema.parse(payload),
        );
        const start = rowVersionToBigInt(response.startCursor);
        if (minStart === undefined || start < minStart) minStart = start;
        const handle = mirrorTable(this.db, table);
        await this.db.transaction("rw", handle, async () => {
          if (page === 0) await handle.clear();
          if (response.rows.length > 0) {
            await handle.bulkPut(response.rows);
          }
        });
        if (!response.hasMore) break;
      }
      pending = pending.filter((t) => t !== table);
      await setSyncState(this.db, "pendingResetBuckets", pending);
    }

    const cursor =
      (await getSyncState(this.db, "cursor")) ?? toRowVersionString(0n);
    if (minStart !== undefined && rowVersionToBigInt(cursor) === 0n) {
      await setSyncState(this.db, "cursor", toRowVersionString(minStart));
    }
  }

  /* ------------------------------- hydration ------------------------------ */

  /** Load persisted engine facts into the snapshot (called by the provider). */
  async hydrate(): Promise<void> {
    const [lastSyncAt, upgrade, killSwitch] = await Promise.all([
      getSyncState(this.db, "lastSyncAt"),
      getSyncState(this.db, "upgradeRequired"),
      getSyncState(this.db, "killSwitch"),
    ]);
    this.patchSnapshot({
      lastSyncAt,
      upgrade,
      killSwitch: killSwitch?.level ?? "none",
      killSwitchMessage: killSwitch?.message,
      ...(upgrade !== undefined &&
      !satisfiesUpgrade(upgrade, this.clientBuild)
        ? { state: "blocked" as const }
        : {}),
    });
  }
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- *
 * Per-database singletons (one engine per open OfflineDb per tab)
 * -------------------------------------------------------------------------- */

const clients = new Map<string, SyncClient>();

/** Get (or lazily create) the engine for a database. */
export function getSyncClient(
  db: OfflineDb,
  options: SyncClientOptions = {},
): SyncClient {
  const existing = clients.get(db.name);
  if (existing !== undefined && !existing.isDisposed()) return existing;
  const client = new SyncClient(db, options);
  clients.set(db.name, client);
  return client;
}

/** Dispose and forget the engine for a database (logout / scope change). */
export function disposeSyncClient(dbName: string): void {
  const existing = clients.get(dbName);
  if (existing !== undefined) {
    existing.dispose();
    clients.delete(dbName);
  }
}
