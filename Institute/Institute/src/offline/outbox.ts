import type { Transaction } from "dexie";
import { z } from "zod";
import { AppError, validationError } from "@/lib/errors";
import { decodeHlc, nextHlc } from "@/lib/hlc";
import {
  MAX_RETRY_BACKOFF_MS,
  OutboxMutationSchema,
  PUSH_BATCH_MAX_BYTES,
  PUSH_BATCH_MAX_MUTATIONS,
  toHlcString,
  UuidSchema,
  type HlcString,
  type MutationType,
  type OutboxMutation,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  getSyncState,
  setSyncState,
  type DeadOutboxEntry,
  type OfflineDb,
  type OutboxEntry,
  type OutboxError,
  type OutboxStatus,
} from "@/offline/db";
import { getRegisteredMutation } from "@/offline/mutation-registry";
import { getOfflineAccess, mayEnqueueOffline } from "@/offline/session-cache";

/**
 * Outbox — the client half of the push protocol (sync-decision §3.3/§5,
 * 05 §3). Single write path: offline-capable modules write through
 * {@link enqueueMutation} even when online; the UI reads Dexie only, so the
 * optimistic mirror write is the render path and the queue drains in the
 * background (sync-client.ts, a later stage, drives push/pull against these
 * primitives).
 *
 * Lifecycle (05 §3.1): `pending → inflight → (pruned on ack | pending on
 * transient failure | dead)`; `pending → parked` on `entityIds` overlap with
 * a dead entry; `parked → pending` when the blocker resolves. Acked entries
 * (`applied`/`skipped`/`held`) are DELETED by {@link pruneAcked} — `held`
 * counts as delivered; resolution is an admin task, not a retry.
 *
 * NOTE on error codes: the `SYNC_*` codes thrown here surface to the CALLER
 * at enqueue time (UI toasts); they never enter the outbox retry
 * classification (`isRetryableCode` treats `SYNC_*` as transient — that
 * applies to wire results, and terminal wire codes like `SYNC_SUPERSEDED`
 * must route through {@link deadLetter}, never the retry path).
 */

const EntityIdsSchema = z.array(UuidSchema).min(1);

/* -------------------------------------------------------------------------- *
 * Enqueue
 * -------------------------------------------------------------------------- */

export interface EnqueueMutationInput<Args = unknown> {
  type: MutationType;
  args: Args;
  /** Every entity the mutation touches — parking keys + status chips. */
  entityIds: readonly string[];
  /**
   * Optimistic mirror writes, run in the SAME transaction as the outbox row
   * (05 §5.2) — rows must carry `_pending: true`. Defaults to the registry's
   * `optimisticApply` for the type.
   */
  optimistic?: (tx: Transaction) => Promise<void> | void;
  /** Clock seam for tests (wall millis). */
  now?: () => number;
}

export interface EnqueuedMutation {
  mutationId: number;
  hlc: HlcString;
  opSchema: number;
  enqueuedAt: string;
  /** `parked` when a dead entry already blocks one of the entityIds. */
  status: OutboxStatus;
}

/**
 * Validate → HLC-stamp → persist outbox row + optimistic mirror writes in
 * ONE Dexie rw transaction (atomic: both commit or neither does, including
 * the persisted HLC clock advance).
 *
 * Enforced here (05 §7): a session snapshot must exist; past the grace
 * window only {@link CAPTURE_ONLY_MUTATION_TYPES} may enqueue.
 */
export async function enqueueMutation<Args = unknown>(
  db: OfflineDb,
  input: EnqueueMutationInput<Args>,
): Promise<EnqueuedMutation> {
  const registration = getRegisteredMutation(input.type);
  if (registration === undefined) {
    throw new AppError(
      "SYNC_UNKNOWN_MUTATION",
      `No mutation is registered for type '${input.type}'.`,
      400,
    );
  }
  let args: unknown;
  try {
    args = registration.parseArgs(input.args);
  } catch (error) {
    if (error instanceof z.ZodError) throw validationError(error);
    throw error;
  }
  const entityIdsParsed = EntityIdsSchema.safeParse(input.entityIds);
  if (!entityIdsParsed.success) throw validationError(entityIdsParsed.error);
  const entityIds = entityIdsParsed.data;
  const now = input.now ?? Date.now;

  return db.transaction("rw", db.tables, async (tx) => {
    const access = await getOfflineAccess(db, now);
    if (access.mode === "none") {
      throw new AppError(
        "SYNC_NO_OFFLINE_SESSION",
        "No offline session snapshot exists. Log in online first.",
        401,
      );
    }
    if (!mayEnqueueOffline(access, input.type)) {
      throw new AppError(
        "SYNC_CAPTURE_ONLY",
        "The offline grace window has lapsed. Only fee and attendance capture may queue until you log in again.",
        403,
      );
    }

    // Write freezes (both leave the queued outbox intact and draining):
    // - `freeze-writes` kill switch (05 §6.4): a client bug is producing bad
    //   mutations — stop the bleeding, drain the good queue.
    // - 426 upgrade gate (sync-decision §8): the client "freezes NEW writes
    //   (outbox intact)" until it has migrated past `minSchemaVersion` —
    //   capturing fresh intents under a superseded local schema is exactly
    //   what the gate exists to prevent. (A build-only gate does not freeze
    //   writes: the capture schema is still current.)
    const killSwitch = await getSyncState(db, "killSwitch");
    if (killSwitch?.level === "freeze-writes") {
      throw new AppError(
        "SYNC_WRITES_FROZEN",
        killSwitch.message ??
          "New offline changes are temporarily disabled by the administrator.",
        423,
      );
    }
    const upgradeRequired = await getSyncState(db, "upgradeRequired");
    if (
      upgradeRequired !== undefined &&
      CLIENT_SCHEMA_VERSION < upgradeRequired.minSchemaVersion
    ) {
      throw new AppError(
        "SYNC_UPGRADE_REQUIRED",
        "This app version is too old to record new changes — update the app; your queued work is preserved.",
        426,
      );
    }

    const hlcState = await getSyncState(db, "hlcState");
    if (hlcState === undefined) {
      throw new AppError(
        "SYNC_DEVICE_NOT_REGISTERED",
        "This device has not been registered for sync.",
        409,
      );
    }
    const hlc = toHlcString(nextHlc(decodeHlc(hlcState), now()));
    await setSyncState(db, "hlcState", hlc);

    const enqueuedAt = new Date(now()).toISOString();
    const blocked = await hasDeadOverlap(db, entityIds);
    const status: OutboxStatus = blocked ? "parked" : "pending";
    const mutationId = await db.outbox.add({
      type: input.type,
      opSchema: registration.opSchema,
      args,
      hlc,
      entityIds: [...entityIds],
      enqueuedAt,
      status,
      attempts: 0,
    });

    const applyOptimistic =
      input.optimistic ??
      ((trans: Transaction) =>
        registration.optimisticApply(trans, args, { hlc, enqueuedAt }));
    await applyOptimistic(tx);

    return {
      mutationId,
      hlc,
      opSchema: registration.opSchema,
      enqueuedAt,
      status,
    };
  });
}

async function hasDeadOverlap(
  db: OfflineDb,
  entityIds: readonly string[],
): Promise<boolean> {
  const count = await db.outbox_dead
    .where("entityIds")
    .anyOf([...entityIds])
    .count();
  return count > 0;
}

/* -------------------------------------------------------------------------- *
 * Wire projection
 * -------------------------------------------------------------------------- */

/** Project a queued entry onto the push wire envelope (validated). */
export function toWireMutation(
  entry: OutboxEntry | DeadOutboxEntry,
): OutboxMutation {
  return OutboxMutationSchema.parse({
    mutationId: entry.mutationId,
    type: entry.type,
    opSchema: entry.opSchema,
    hlc: entry.hlc,
    args: entry.args,
    entityIds: entry.entityIds,
    enqueuedAt: entry.enqueuedAt,
  });
}

function wireSizeBytes(entry: OutboxEntry): number {
  return new TextEncoder().encode(JSON.stringify(toWireMutation(entry)))
    .length;
}

/* -------------------------------------------------------------------------- *
 * Push-batch selection and state transitions
 * -------------------------------------------------------------------------- */

export interface TakePushBatchOptions {
  /** Capped at PUSH_BATCH_MAX_MUTATIONS (200). */
  limit?: number;
  /** Capped at PUSH_BATCH_MAX_BYTES (800 KiB). */
  maxBytes?: number;
  now?: () => number;
}

/**
 * Atomically select the FIFO batch of `pending` entries (≤ 200 / ≤ 800 KiB)
 * and mark them `inflight`. Returns `[]` while the head entry's backoff
 * (`nextAttemptAt`) has not elapsed — backoff is per-queue: head-of-line
 * blocking is intended (05 §3.3). `parked` entries are skipped.
 */
export async function takePushBatch(
  db: OfflineDb,
  options: TakePushBatchOptions = {},
): Promise<OutboxEntry[]> {
  const limit = Math.min(
    options.limit ?? PUSH_BATCH_MAX_MUTATIONS,
    PUSH_BATCH_MAX_MUTATIONS,
  );
  const maxBytes = Math.min(
    options.maxBytes ?? PUSH_BATCH_MAX_BYTES,
    PUSH_BATCH_MAX_BYTES,
  );
  const now = options.now ?? Date.now;

  return db.transaction("rw", db.outbox, async () => {
    // Index scan on `status` yields mutationId (primary-key) order within
    // the equal status value — FIFO by construction.
    const pending = await db.outbox.where("status").equals("pending").toArray();
    const head = pending[0];
    if (head === undefined) return [];
    if (
      head.nextAttemptAt !== undefined &&
      Date.parse(head.nextAttemptAt) > now()
    ) {
      return [];
    }
    const batch: OutboxEntry[] = [];
    let bytes = 0;
    for (const entry of pending) {
      if (batch.length >= limit) break;
      const size = wireSizeBytes(entry);
      if (batch.length > 0 && bytes + size > maxBytes) break;
      batch.push(entry);
      bytes += size;
    }
    for (const entry of batch) {
      await db.outbox.update(entry.mutationId, { status: "inflight" });
    }
    return batch.map((entry) => ({ ...entry, status: "inflight" as const }));
  });
}

/** Backoff base: 5 s doubling per attempt (05 §3.3). */
export const BACKOFF_BASE_MS = 5_000;
/** Uniform jitter added to every backoff delay. */
export const BACKOFF_JITTER_MS = 1_000;

/** `min(5s · 2^attempts + jitter(0–1s), 24h)` (05 §3.3). */
export function computeBackoffMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  const jitter = Math.floor(random() * BACKOFF_JITTER_MS);
  return Math.min(BACKOFF_BASE_MS * 2 ** attempts + jitter, MAX_RETRY_BACKOFF_MS);
}

export interface RequeueTransientOptions {
  /** Last transient error, recorded for the queue drawer. */
  error?: OutboxError;
  now?: () => number;
  random?: () => number;
}

/**
 * Transient failure (5xx, network, deadlock, 409 SYNC_SEQUENCE_GAP):
 * `inflight → pending` with `attempts + 1`; the recomputed backoff is stored
 * as `nextAttemptAt` on the queue HEAD only (per-queue backoff). Any
 * trigger-class event may clear it via {@link clearBackoff} — backoff
 * protects the server from a tight loop, not the user.
 */
export async function requeueTransient(
  db: OfflineDb,
  options: RequeueTransientOptions = {},
): Promise<{ requeued: number; nextAttemptAt: string | undefined }> {
  const now = options.now ?? Date.now;
  return db.transaction("rw", db.outbox, async () => {
    const inflight = await db.outbox
      .where("status")
      .equals("inflight")
      .toArray();
    for (const entry of inflight) {
      await db.outbox.update(entry.mutationId, {
        status: "pending",
        attempts: entry.attempts + 1,
        ...(options.error === undefined ? {} : { error: options.error }),
      });
    }
    const head = await db.outbox.where("status").equals("pending").first();
    if (head === undefined) {
      return { requeued: inflight.length, nextAttemptAt: undefined };
    }
    const delay = computeBackoffMs(head.attempts, options.random);
    const nextAttemptAt = new Date(now() + delay).toISOString();
    await db.outbox.update(head.mutationId, { nextAttemptAt });
    return { requeued: inflight.length, nextAttemptAt };
  });
}

/** Reset the retry timer (online/visibility/new-mutation triggers, 05 §3.3). */
export async function clearBackoff(db: OfflineDb): Promise<void> {
  await db.transaction("rw", db.outbox, async () => {
    const timed = await db.outbox
      .filter((entry) => entry.nextAttemptAt !== undefined)
      .toArray();
    for (const entry of timed) {
      await db.outbox.update(entry.mutationId, { nextAttemptAt: undefined });
    }
  });
}

/**
 * Boot recovery: entries stuck `inflight` after a crash mid-push go back to
 * `pending` unchanged — blind resend is safe (`(deviceId, mutationId)`
 * dedupe returns stored results; sync-decision §9).
 */
export async function recoverInflight(db: OfflineDb): Promise<number> {
  return db.transaction("rw", db.outbox, async () => {
    const inflight = await db.outbox
      .where("status")
      .equals("inflight")
      .toArray();
    for (const entry of inflight) {
      await db.outbox.update(entry.mutationId, { status: "pending" });
    }
    return inflight.length;
  });
}

/**
 * Prune everything at or below the server watermark (`lastMutationId` from a
 * push or pull response): those entries are delivered (`applied`, `skipped`
 * or `held`) regardless of local status. Also records
 * `sync_state.lastServerAck`.
 */
export async function pruneAcked(
  db: OfflineDb,
  lastMutationId: number,
): Promise<number> {
  return db.transaction("rw", [db.outbox, db.sync_state], async () => {
    const deleted = await db.outbox
      .where(":id")
      .belowOrEqual(lastMutationId)
      .delete();
    const previous = (await getSyncState(db, "lastServerAck")) ?? 0;
    await setSyncState(
      db,
      "lastServerAck",
      Math.max(previous, lastMutationId),
    );
    return deleted;
  });
}

/* -------------------------------------------------------------------------- *
 * Dead letters and poison-chain parking (sync-decision §5/§9, 05 §3.1)
 * -------------------------------------------------------------------------- */

/**
 * Deterministic reject (`VAL_*`, `PERM_*`, `SYNC_SUPERSEDED`, …): move the
 * entry to `outbox_dead` PRESERVING the full payload and the server error,
 * then park pending entries whose `entityIds` overlap — mirroring the
 * server-side parking rule so client and server agree on what is stuck. The
 * server watermark advances past deterministic rejects, so the queue never
 * wedges.
 */
export async function deadLetter(
  db: OfflineDb,
  mutationId: number,
  error: OutboxError,
  now: () => number = Date.now,
): Promise<{ parked: number }> {
  return db.transaction("rw", [db.outbox, db.outbox_dead], async () => {
    const entry = await db.outbox.get(mutationId);
    if (entry === undefined) {
      throw new AppError(
        "SYNC_OUTBOX_ENTRY_NOT_FOUND",
        `Outbox entry ${mutationId} does not exist.`,
        404,
      );
    }
    await db.outbox.delete(mutationId);
    await db.outbox_dead.put({
      ...entry,
      status: "dead",
      error,
      deadAt: new Date(now()).toISOString(),
    });
    const parked = await parkDependents(db, entry.entityIds);
    return { parked };
  });
}

/** Park pending entries whose `entityIds` overlap the given keys. */
export async function parkDependents(
  db: OfflineDb,
  entityIds: readonly string[],
): Promise<number> {
  return db.transaction("rw", db.outbox, async () => {
    // Multi-entry index matches can repeat a record — dedupe by primary key.
    const overlapping = await db.outbox
      .where("entityIds")
      .anyOf([...entityIds])
      .toArray();
    const ids = [
      ...new Set(
        overlapping
          .filter((entry) => entry.status === "pending")
          .map((entry) => entry.mutationId),
      ),
    ];
    for (const id of ids) {
      await db.outbox.update(id, { status: "parked" });
    }
    return ids.length;
  });
}

/**
 * Release parked entries whose `entityIds` no longer overlap ANY dead entry
 * (`parked → pending`). Call after a dead letter is discarded or replayed.
 */
export async function releaseParked(db: OfflineDb): Promise<number> {
  return db.transaction("rw", [db.outbox, db.outbox_dead], async () => {
    const deadIds = new Set<string>();
    await db.outbox_dead.each((dead) => {
      for (const id of dead.entityIds) deadIds.add(id);
    });
    const parked = await db.outbox.where("status").equals("parked").toArray();
    let released = 0;
    for (const entry of parked) {
      if (!entry.entityIds.some((id) => deadIds.has(id))) {
        await db.outbox.update(entry.mutationId, { status: "pending" });
        released += 1;
      }
    }
    return released;
  });
}

/** Drop a dead letter (user/admin discard) and release its dependents. */
export async function discardDeadLetter(
  db: OfflineDb,
  mutationId: number,
): Promise<{ released: number }> {
  return db.transaction("rw", [db.outbox, db.outbox_dead], async () => {
    const dead = await db.outbox_dead.get(mutationId);
    if (dead === undefined) {
      throw new AppError(
        "SYNC_DEAD_LETTER_NOT_FOUND",
        `Dead-lettered mutation ${mutationId} does not exist.`,
        404,
      );
    }
    await db.outbox_dead.delete(mutationId);
    const released = await releaseParked(db);
    return { released };
  });
}

/**
 * Re-enqueue a dead letter as a NEW mutation after a fix (05 §3.1). The
 * payload re-validates against the CURRENT registry and receives a fresh
 * `mutationId`, HLC and (current) `opSchema` — this is an explicit re-capture
 * by the operator, not a rewrite of a queued entry, so G2 is not violated.
 * The mirror already reflects the original optimistic write, so no
 * optimistic callback runs.
 */
export async function requeueDeadLetterAsNew(
  db: OfflineDb,
  mutationId: number,
  options: { now?: () => number } = {},
): Promise<EnqueuedMutation> {
  return db.transaction("rw", db.tables, async () => {
    const dead = await db.outbox_dead.get(mutationId);
    if (dead === undefined) {
      throw new AppError(
        "SYNC_DEAD_LETTER_NOT_FOUND",
        `Dead-lettered mutation ${mutationId} does not exist.`,
        404,
      );
    }
    await db.outbox_dead.delete(mutationId);
    const enqueued = await enqueueMutation(db, {
      type: dead.type,
      args: dead.args,
      entityIds: dead.entityIds,
      optimistic: () => undefined,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    await releaseParked(db);
    return enqueued;
  });
}

/* -------------------------------------------------------------------------- *
 * Queue introspection (global badge / queue drawer, 05 §5.4)
 * -------------------------------------------------------------------------- */

export interface OutboxCounts {
  pending: number;
  inflight: number;
  parked: number;
  dead: number;
}

export async function outboxCounts(db: OfflineDb): Promise<OutboxCounts> {
  const [pending, inflight, parked, dead] = await Promise.all([
    db.outbox.where("status").equals("pending").count(),
    db.outbox.where("status").equals("inflight").count(),
    db.outbox.where("status").equals("parked").count(),
    db.outbox_dead.count(),
  ]);
  return { pending, inflight, parked, dead };
}
