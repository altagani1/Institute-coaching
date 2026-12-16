import { Dexie } from "dexie";
import type { DexieOptions, Table, Transaction } from "dexie";
import type { ErrorCode } from "@/lib/errors";
import type {
  DeviceCode,
  HlcString,
  KillSwitchLevel,
  MutationType,
  RowVersionString,
  UpgradeRequiredDetails,
} from "@/lib/sync-protocol";

/**
 * Local database (sync-decision §2/§3.3, 05 §2) — Dexie v4 on IndexedDB.
 *
 * One database per `(institute, user)` — `ierp/${instituteId}/${userId}`
 * (05 §2.1): outbox namespacing by construction, per-user crypto seam, and
 * revocation/logout purge is a single `indexedDB.deleteDatabase`.
 *
 * The mirror is a normalized Postgres subset: store and column names are
 * identical to the Prisma `@@map` output, so pulled row images upsert
 * verbatim. No local FK enforcement — integrity is validated at server
 * rebase. The client renders conflict hints from `version`/`hlc`/`field_hlc`
 * but NEVER merges locally; merge authority is exclusively server-side.
 *
 * ## Local migration policy (05 §2.3, binding)
 *
 * - {@link CLIENT_SCHEMA_VERSION} (the spec's `LOCAL_SCHEMA_VERSION`) is a
 *   single integer bumped in the same PR as any store change; it is the
 *   `schemaVersion` sent on every sync request and mirrored into
 *   `sync_devices.client_schema_version`.
 * - Migrations are appended to {@link LOCAL_MIGRATIONS} — never edited in
 *   place — and run at boot, before the sync loop starts.
 * - Mirror stores are disposable: the default migration strategy is to drop
 *   a mirror table and mark its bucket in `sync_state.pendingResetBuckets`
 *   for re-bootstrap (the server is authoritative; re-download is cheap).
 *   Row-by-row `upgrade()` transforms are reserved for infra tables.
 * - **The outbox is never rewritten client-side (graft G2).** Queued
 *   mutations keep their capture-time `opSchema`; op-schema up-conversion is
 *   SERVER-side (last 2 generations, ≥ 30 days). A migration may add indexes
 *   to `outbox`/`outbox_dead` but must never touch row payloads.
 * - Downgrades are refused: Dexie throws `VersionError` and the app forces
 *   the SW update cycle. We never attempt backward migrations.
 */

/* -------------------------------------------------------------------------- *
 * Row types
 * -------------------------------------------------------------------------- */

/**
 * A mirror-table row. Pulled rows are full snake_case Postgres row images
 * (sync-decision §3.1); locally-minted optimistic rows carry `_pending: true`
 * and `_hlc` (05 §2.2 conventions) until the canonical pulled row replaces
 * them. `deleted_at` exists only on soft-delete tables; `field_hlc` only on
 * category-M tables.
 */
export interface MirrorRow {
  /** UUID primary key (client-minted UUIDv7 for new rows; ADR-3). */
  id: string;
  institute_id?: string;
  version?: number;
  row_version?: RowVersionString;
  hlc?: HlcString;
  deleted_at?: string | null;
  field_hlc?: Record<string, HlcString>;
  /** Optimistic marker — replaced by the authoritative pulled row on ack. */
  _pending?: boolean;
  /** Capture-time HLC of the local write that produced this optimistic row. */
  _hlc?: HlcString;
  [column: string]: unknown;
}

/**
 * Client-side outbox lifecycle states (sync-decision §3.3, 05 §3.1).
 * Terminology mapping per 05 §3.1: *pushing* = `inflight`; *acked* entries
 * are deleted (pruned by `lastMutationId`), not stored; *conflicted* is not
 * an outbox state (conflicts resolve server-side into `sync_conflicts`);
 * *poisoned* = `dead`, moved to `outbox_dead` with dependents `parked`.
 */
export const OUTBOX_STATUSES = ["pending", "inflight", "parked"] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

/** Error payload stored on failed/dead outbox entries (server envelope shape). */
export interface OutboxError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

/** One queued mutation. Wire projection = `toWireMutation` in outbox.ts. */
export interface OutboxEntry {
  /**
   * Gap-free per-device monotonic counter (Dexie auto-increment; IndexedDB
   * rolls the key generator back on abort) — the push FIFO order and half of
   * the server idempotency key `(deviceId, mutationId)`.
   */
  mutationId: number;
  type: MutationType;
  /** Frozen at capture (G2) — the server up-converts stale generations. */
  opSchema: number;
  args: unknown;
  hlc: HlcString;
  /** Parking keys (poison-chain isolation) + per-record status derivation. */
  entityIds: string[];
  /** Capture-time instant (untrusted device clock; forensic only). */
  enqueuedAt: string;
  status: OutboxStatus;
  attempts: number;
  /** Earliest next push attempt (per-queue backoff, stored on the head). */
  nextAttemptAt?: string;
  /** Last transient error (forensic; shown in the queue drawer). */
  error?: OutboxError;
}

/** Insert shape: `mutationId` is assigned by the auto-increment generator. */
export type OutboxEntryInsert = Omit<OutboxEntry, "mutationId"> & {
  mutationId?: number;
};

/** A dead-lettered mutation: full payload preserved for operator replay. */
export interface DeadOutboxEntry extends Omit<OutboxEntry, "status"> {
  status: "dead";
  error: OutboxError;
  deadAt: string;
}

/* -------------------------------------------------------------------------- *
 * sync_state — typed singleton key/value rows (sync-decision §3.3)
 * -------------------------------------------------------------------------- */

export interface SyncStateValues {
  /** Server-issued device id (UUIDv7) from register-device. */
  deviceId: string;
  /** 4-char base32 code — HLC device component + provisional-number prefix. */
  deviceCode: DeviceCode;
  /** Pull cursor: last `row_version` seen (`"0"` before first delta). */
  cursor: RowVersionString;
  epoch: number;
  scopeVersion: number;
  /** CLIENT_SCHEMA_VERSION at last registration/migration. */
  schemaVersion: number;
  /** Server push watermark at last ack — prunes the outbox. */
  lastServerAck: number;
  /** Persisted HLC clock state (encoded) — advanced on every enqueue. */
  hlcState: HlcString;
  /** Provisional business-number sequence (`PRV-{deviceCode}-{seq}`). */
  localReceiptSeq: number;
  /** Eviction sentinel (05 §2.4): missing at boot ⇒ storage was wiped. */
  sentinel: true;
  /** Result of `navigator.storage.persist()`. */
  persisted: boolean;
  /** Buckets to drop + re-bootstrap (scope resets, disposable migrations). */
  pendingResetBuckets: string[];
  /** Instant of the last fully successful push+pull run (sync-client.ts). */
  lastSyncAt: string;
  /**
   * Persisted 426 gate (sync-decision §8): written when the server answers
   * `SYNC_UPGRADE_REQUIRED` (or a response's `minSchemaVersion`/
   * `minClientBuild` outgrows this client). While unsatisfied it freezes NEW
   * writes (outbox intact — `enqueueMutation` consults it) and holds the
   * engine in the `blocked` state; cleared on the first run after the client
   * catches up.
   */
  upgradeRequired: UpgradeRequiredDetails;
  /**
   * Last `control.killSwitch` seen on a push/pull response (05 §6.4),
   * persisted across boots. `freeze-writes` blocks new enqueues; `pause-sync`
   * and `disable-offline` stop the sync loops (the engine still probes for
   * the all-clear). No level ever purges the outbox.
   */
  killSwitch: { level: KillSwitchLevel; message?: string };
}

export type SyncStateKey = keyof SyncStateValues;

/** Distributive row union so `key` and `value` stay correlated. */
export type SyncStateRow = {
  [K in SyncStateKey]: { key: K; value: SyncStateValues[K] };
}[SyncStateKey];

/** Untyped at rest; session-cache.ts parses values with Zod on read. */
export interface SessionCacheRow {
  key: string;
  value: unknown;
}

/* -------------------------------------------------------------------------- *
 * Schema — version 1, transcribed EXACTLY from 05 §2.2
 * -------------------------------------------------------------------------- */

/**
 * Mirror stores enumerate every SYNC-marked table in 02; role buckets decide
 * which arrive populated. Index strings are the actual Dexie schema (primary
 * key first; `[a+b]` = compound; `*x` = multi-entry). Only indexed fields are
 * listed — Dexie stores full row images regardless. No Dexie index is ever
 * declared on an encrypted field (05 §10).
 */
export const MIRROR_STORES_V1 = {
  // ---- mirror: category M (mutable master) ----
  students: "id, admission_no, status", // the class/section/batch triple lives on enrollments, not here
  guardians: "id, student_id",
  student_phones: "id, student_id", // offline admission needs these two — M per 02 open question 1
  enrollments: "id, student_id, [class_id+section_id+batch_id]",
  student_subjects: "id, enrollment_id",
  teachers: "id, employment_status",
  teacher_assignments: "id, teacher_id, [class_id+section_id+batch_id]",
  classes: "id",
  sections: "id, class_id",
  batches: "id",
  subjects: "id", // institute-global — no class linkage (02 §3.5)
  // ---- mirror: category S (singleton natural-key merge) ----
  // Teacher attendance is NOT a separate store: same two tables,
  // sheet_type='teacher' (02 §5.2, sync-decision §4); the
  // [sheet_type+attendance_date] index is the teacher-day lookup.
  attendance_sheets:
    "id, attendance_date, [class_id+section_id+batch_id+attendance_date], [sheet_type+attendance_date]",
  attendance_entries:
    "id, sheet_id, [sheet_id+student_id], [sheet_id+teacher_id]",
  mark_entries:
    "id, test_session_id, [test_session_id+student_id+subject_id]",
  // ---- mirror: category F (append-only financial) ----
  fee_payments:
    "id, student_id, intended_invoice_id, collected_at, recorded_at, status",
  payment_voids: "id, payment_id",
  expense_vouchers: "id, expense_date, category_id",
  // ---- mirror: category R (pull-only reference) ----
  fee_invoices: "id, student_id, due_date, [student_id+status]",
  fee_invoice_items: "id, invoice_id",
  payment_allocations: "id, payment_id, invoice_id", // ledger display
  fee_structures: "id",
  fee_structure_items: "id, fee_structure_id", // items carry the amounts
  student_fee_assignments: "id, enrollment_id",
  student_discounts: "id, student_id",
  late_fee_rules: "id",
  expense_categories: "id", // offline voucher entry needs the category list
  academic_sessions: "id",
  class_schedules: "id, teacher_id",
  test_sessions: "id",
  tests: "id, test_session_id",
  grading_schemes: "id",
  grading_scheme_bands: "id, grading_scheme_id",
  salary_payslips: "id, teacher_id",
  announcements: "id, expires_at",
  announcement_targets: "id, announcement_id",
  institute_settings: "id",
} as const satisfies Record<string, string>;

/** Client-only infra stores (sync-decision §3.3). */
export const INFRA_STORES_V1 = {
  outbox: "++mutationId, status, nextAttemptAt, *entityIds",
  outbox_dead: "mutationId, *entityIds",
  sync_state: "key",
  session_cache: "key",
} as const satisfies Record<string, string>;

export const OFFLINE_SCHEMA_V1 = {
  ...MIRROR_STORES_V1,
  ...INFRA_STORES_V1,
} as const;

/**
 * v2 (teachers module, 07 §4): `teacher_qualifications`,
 * `teacher_performance_notes` and `teacher_salary_revisions` ratified into
 * the sync whitelist (07 line-5 open question — resolved). Admin-only pull
 * buckets; every read is the single `teacher_id` index lookup.
 */
export const TEACHER_SATELLITE_STORES_V2 = {
  teacher_qualifications: "id, teacher_id",
  teacher_performance_notes: "id, teacher_id",
  teacher_salary_revisions: "id, teacher_id",
} as const satisfies Record<string, string>;

/** The CURRENT full mirror-store map (v1 + every later addition). */
export const MIRROR_STORES = {
  ...MIRROR_STORES_V1,
  ...TEACHER_SATELLITE_STORES_V2,
} as const;

/** The CURRENT full store map (mirror + infra). */
export const OFFLINE_SCHEMA = {
  ...MIRROR_STORES,
  ...INFRA_STORES_V1,
} as const;

export type MirrorTableName = keyof typeof MIRROR_STORES;
export type InfraTableName = keyof typeof INFRA_STORES_V1;

export const MIRROR_TABLE_NAMES = Object.keys(
  MIRROR_STORES,
) as readonly MirrorTableName[];
export const INFRA_TABLE_NAMES = Object.keys(
  INFRA_STORES_V1,
) as readonly InfraTableName[];

/* -------------------------------------------------------------------------- *
 * Versioned migrations
 * -------------------------------------------------------------------------- */

export interface LocalMigration {
  readonly version: number;
  /** Full store map for this version (`null` drops a store). */
  readonly stores: Readonly<Record<string, string | null>>;
  /**
   * Row-by-row transform (infra tables only — mirror tables are dropped and
   * re-bootstrapped instead; `outbox`/`outbox_dead` payloads are untouchable
   * per G2).
   */
  readonly upgrade?: (tx: Transaction) => PromiseLike<unknown> | void;
}

/** Append-only. The last entry's version must equal CLIENT_SCHEMA_VERSION. */
export const LOCAL_MIGRATIONS: readonly LocalMigration[] = [
  { version: 1, stores: OFFLINE_SCHEMA_V1 },
  // Dexie store maps are per-version DIFFS: v2 only adds the new stores.
  { version: 2, stores: TEACHER_SATELLITE_STORES_V2 },
];

/**
 * The spec's `LOCAL_SCHEMA_VERSION` (05 §2.2/§2.3): sent as `schemaVersion`
 * on every sync request (426 gate, sync-decision §8). Bump in the same PR as
 * any Dexie store change, appending a {@link LOCAL_MIGRATIONS} entry.
 */
export const CLIENT_SCHEMA_VERSION = 2;

/* -------------------------------------------------------------------------- *
 * Database class
 * -------------------------------------------------------------------------- */

export interface OfflineDbScope {
  instituteId: string;
  userId: string;
}

/** Injectable IndexedDB implementation (fake-indexeddb in unit tests). */
export interface OfflineDbOptions {
  indexedDB?: DexieOptions["indexedDB"];
  IDBKeyRange?: DexieOptions["IDBKeyRange"];
}

/** `ierp/${instituteId}/${userId}` (05 §2.1). */
export function offlineDbName(scope: OfflineDbScope): string {
  if (scope.instituteId === "" || scope.userId === "") {
    throw new RangeError("offlineDbName requires instituteId and userId");
  }
  return `ierp/${scope.instituteId}/${scope.userId}`;
}

export class OfflineDb extends Dexie {
  // ---- mirror: category M ----
  students!: Table<MirrorRow, string>;
  guardians!: Table<MirrorRow, string>;
  student_phones!: Table<MirrorRow, string>;
  enrollments!: Table<MirrorRow, string>;
  student_subjects!: Table<MirrorRow, string>;
  teachers!: Table<MirrorRow, string>;
  teacher_assignments!: Table<MirrorRow, string>;
  // v2 teacher-satellite stores (admin bucket).
  teacher_qualifications!: Table<MirrorRow, string>;
  teacher_performance_notes!: Table<MirrorRow, string>;
  teacher_salary_revisions!: Table<MirrorRow, string>;
  classes!: Table<MirrorRow, string>;
  sections!: Table<MirrorRow, string>;
  batches!: Table<MirrorRow, string>;
  subjects!: Table<MirrorRow, string>;
  // ---- mirror: category S ----
  attendance_sheets!: Table<MirrorRow, string>;
  attendance_entries!: Table<MirrorRow, string>;
  mark_entries!: Table<MirrorRow, string>;
  // ---- mirror: category F ----
  fee_payments!: Table<MirrorRow, string>;
  payment_voids!: Table<MirrorRow, string>;
  expense_vouchers!: Table<MirrorRow, string>;
  // ---- mirror: category R ----
  fee_invoices!: Table<MirrorRow, string>;
  fee_invoice_items!: Table<MirrorRow, string>;
  payment_allocations!: Table<MirrorRow, string>;
  fee_structures!: Table<MirrorRow, string>;
  fee_structure_items!: Table<MirrorRow, string>;
  student_fee_assignments!: Table<MirrorRow, string>;
  student_discounts!: Table<MirrorRow, string>;
  late_fee_rules!: Table<MirrorRow, string>;
  expense_categories!: Table<MirrorRow, string>;
  academic_sessions!: Table<MirrorRow, string>;
  class_schedules!: Table<MirrorRow, string>;
  test_sessions!: Table<MirrorRow, string>;
  tests!: Table<MirrorRow, string>;
  grading_schemes!: Table<MirrorRow, string>;
  grading_scheme_bands!: Table<MirrorRow, string>;
  salary_payslips!: Table<MirrorRow, string>;
  announcements!: Table<MirrorRow, string>;
  announcement_targets!: Table<MirrorRow, string>;
  institute_settings!: Table<MirrorRow, string>;
  // ---- infra ----
  outbox!: Table<OutboxEntry, number, OutboxEntryInsert>;
  outbox_dead!: Table<DeadOutboxEntry, number>;
  sync_state!: Table<SyncStateRow, SyncStateKey>;
  session_cache!: Table<SessionCacheRow, string>;

  constructor(name: string, options: OfflineDbOptions = {}) {
    super(name, {
      ...(options.indexedDB === undefined
        ? {}
        : { indexedDB: options.indexedDB }),
      ...(options.IDBKeyRange === undefined
        ? {}
        : { IDBKeyRange: options.IDBKeyRange }),
    });
    for (const migration of LOCAL_MIGRATIONS) {
      const version = this.version(migration.version).stores({
        ...migration.stores,
      });
      if (migration.upgrade !== undefined) {
        version.upgrade(migration.upgrade);
      }
    }
  }
}

/** Typed access to a mirror table by (dynamic) Postgres table name. */
export function mirrorTable(
  db: OfflineDb,
  table: MirrorTableName,
): Table<MirrorRow, string> {
  return db[table];
}

/* -------------------------------------------------------------------------- *
 * Instance cache (one open connection per scope; Dexie is cross-tab)
 * -------------------------------------------------------------------------- */

const openDbs = new Map<string, OfflineDb>();

/** Get (or lazily create) the per-(institute, user) database. */
export function openOfflineDb(
  scope: OfflineDbScope,
  options: OfflineDbOptions = {},
): OfflineDb {
  const name = offlineDbName(scope);
  const cached = openDbs.get(name);
  if (cached !== undefined && !cached.hasBeenClosed() && !cached.hasFailed()) {
    return cached;
  }
  const db = new OfflineDb(name, options);
  openDbs.set(name, db);
  return db;
}

/** Close and forget a cached connection (logout without purge). */
export function closeOfflineDb(scope: OfflineDbScope): void {
  const name = offlineDbName(scope);
  const cached = openDbs.get(name);
  if (cached !== undefined) {
    cached.close();
    openDbs.delete(name);
  }
}

/**
 * Wipe a scope's database (logout purge / `401 SYNC_DEVICE_REVOKED` remote
 * wipe — sync-decision §7). Unsynced work is lost; callers must show the
 * "unsynced work will be lost" interstitial first (05 §10 wipe paths).
 */
export async function deleteOfflineDb(
  scope: OfflineDbScope,
  options: OfflineDbOptions = {},
): Promise<void> {
  const name = offlineDbName(scope);
  const cached = openDbs.get(name);
  openDbs.delete(name);
  const db = cached ?? new OfflineDb(name, options);
  await db.delete({ disableAutoOpen: true });
}

/* -------------------------------------------------------------------------- *
 * sync_state accessors
 * -------------------------------------------------------------------------- */

export async function getSyncState<K extends SyncStateKey>(
  db: OfflineDb,
  key: K,
): Promise<SyncStateValues[K] | undefined> {
  const row = await db.sync_state.get(key);
  // Safe: setSyncState is the only writer and correlates key with value.
  return row === undefined ? undefined : (row.value as SyncStateValues[K]);
}

export async function setSyncState<K extends SyncStateKey>(
  db: OfflineDb,
  key: K,
  value: SyncStateValues[K],
): Promise<void> {
  await db.sync_state.put({ key, value } as SyncStateRow);
}

/**
 * Eviction check (05 §2.4): the sentinel is written at device registration;
 * missing at boot ⇒ storage was wiped ⇒ clean re-registration + bootstrap.
 */
export async function hasStorageSentinel(db: OfflineDb): Promise<boolean> {
  return (await getSyncState(db, "sentinel")) === true;
}
