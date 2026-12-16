import { z } from "zod";
import type { Role } from "@/lib/permissions";
import {
  IsoInstantSchema,
  mutationType,
  OFFLINE_GRACE_DAYS,
  UuidSchema,
  type MutationType,
} from "@/lib/sync-protocol";
import type { OfflineDb } from "@/offline/db";

/**
 * Offline auth snapshot (sync-decision §7, 05 §7) — capture-only policy.
 *
 * On each successful session refresh the client persists a snapshot here.
 * Offline, route guards and outbox enqueue honor the snapshot together with
 * the static in-bundle permission catalog (ADR-5 — zero staleness); an
 * expired access token offline is irrelevant because no server calls occur.
 *
 * Past `offlineGraceUntil` (graft G3): **capture-only mode** — cash and
 * attendance capture still enqueue behind a persistent re-login banner; all
 * other writes and all pushes are blocked until re-auth. This is safe because
 * every mutation is re-authorized server-side at replay against the user's
 * CURRENT permissions.
 */

/* -------------------------------------------------------------------------- *
 * Snapshot
 * -------------------------------------------------------------------------- */

export const SESSION_SNAPSHOT_KEY = "session";

/** Key reserved for the PIN-wrapped data key (05 §10; stage-later). */
export const WRAPPED_DATA_KEY_KEY = "wrappedDataKey";

const ROLES = [
  "super_admin",
  "admin",
  "teacher",
  "receptionist",
] as const satisfies readonly Role[];

export const SessionSnapshotSchema = z.object({
  userId: UuidSchema,
  instituteId: UuidSchema,
  role: z.enum(ROLES),
  /**
   * Permission CATALOG version — the catalog itself ships in the bundle.
   * The live session carries this as the 16-hex `pv` hash (04 §1.3); an
   * integer form is also accepted for fixtures and future numeric schemes.
   */
  permissionsVersion: z.union([z.string().min(1), z.int().min(1)]),
  /** Scope descriptor for pull buckets (`sync_scope_versions`). */
  scopeVersion: z.int().min(1),
  sessionId: z.string().min(1).optional(),
  refreshedAt: IsoInstantSchema,
  /** `refreshedAt + 14d` — the offline-work window (sync-decision §7). */
  offlineGraceUntil: IsoInstantSchema,
});
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const OFFLINE_GRACE_MS = OFFLINE_GRACE_DAYS * 24 * 60 * 60 * 1_000;

export function computeOfflineGraceUntil(nowMs: number): string {
  return new Date(nowMs + OFFLINE_GRACE_MS).toISOString();
}

export interface SnapshotSessionInput {
  userId: string;
  instituteId: string;
  role: Role;
  /** The session's `pv` catalog hash (string) or a numeric fixture version. */
  permissionsVersion: string | number;
  scopeVersion: number;
  sessionId?: string;
}

/**
 * Persist (or refresh) the offline session snapshot; call on login and on
 * every successful token refresh — each call renews the 14-day grace window.
 */
export async function snapshotSession(
  db: OfflineDb,
  input: SnapshotSessionInput,
  now: () => number = Date.now,
): Promise<SessionSnapshot> {
  const nowMs = now();
  const snapshot = SessionSnapshotSchema.parse({
    ...input,
    refreshedAt: new Date(nowMs).toISOString(),
    offlineGraceUntil: computeOfflineGraceUntil(nowMs),
  });
  await db.session_cache.put({ key: SESSION_SNAPSHOT_KEY, value: snapshot });
  return snapshot;
}

/** Raw snapshot, if present and well-formed (corrupt rows read as absent). */
export async function getOfflineSession(
  db: OfflineDb,
): Promise<SessionSnapshot | undefined> {
  const row = await db.session_cache.get(SESSION_SNAPSHOT_KEY);
  if (row === undefined) return undefined;
  const parsed = SessionSnapshotSchema.safeParse(row.value);
  return parsed.success ? parsed.data : undefined;
}

/** Logout without purge (the full wipe path is `deleteOfflineDb`). */
export async function clearSessionSnapshot(db: OfflineDb): Promise<void> {
  await db.session_cache.delete(SESSION_SNAPSHOT_KEY);
}

/* -------------------------------------------------------------------------- *
 * Access modes / capture-only policy
 * -------------------------------------------------------------------------- */

export type OfflineAccess =
  /** No (valid) snapshot: nothing may enqueue; user must log in online. */
  | { mode: "none"; session?: undefined }
  /** Within the 14-day grace window: normal offline operation. */
  | { mode: "full"; session: SessionSnapshot }
  /** Past grace (G3): reads + capture-only enqueues behind a re-login banner. */
  | { mode: "capture-only"; session: SessionSnapshot };

export function isWithinOfflineGrace(
  snapshot: SessionSnapshot,
  nowMs: number,
): boolean {
  return nowMs <= Date.parse(snapshot.offlineGraceUntil);
}

export async function getOfflineAccess(
  db: OfflineDb,
  now: () => number = Date.now,
): Promise<OfflineAccess> {
  const session = await getOfflineSession(db);
  if (session === undefined) return { mode: "none" };
  return isWithinOfflineGrace(session, now())
    ? { mode: "full", session }
    : { mode: "capture-only", session };
}

/**
 * The only mutation types that may still enqueue past the grace window
 * (sync-decision §7: "never lose a cash collection over a token").
 */
export const CAPTURE_ONLY_MUTATION_TYPES: ReadonlySet<MutationType> = new Set([
  mutationType("fees.recordPayment"),
  mutationType("attendance.markSheet"),
]);

/** Enqueue gate consulted by `enqueueMutation` (05 §7). */
export function mayEnqueueOffline(
  access: OfflineAccess,
  type: MutationType,
): boolean {
  switch (access.mode) {
    case "none":
      return false;
    case "full":
      return true;
    case "capture-only":
      return CAPTURE_ONLY_MUTATION_TYPES.has(type);
  }
}

/** Pushes are blocked until re-auth once the grace window has lapsed. */
export function mayPushOffline(access: OfflineAccess): boolean {
  return access.mode === "full";
}

/** Banner-state surface for the persistent re-login banner (G3). */
export function isCaptureOnly(
  access: OfflineAccess,
): access is Extract<OfflineAccess, { mode: "capture-only" }> {
  return access.mode === "capture-only";
}

/* -------------------------------------------------------------------------- *
 * At-rest crypto seam (05 §10) — stage-later
 * -------------------------------------------------------------------------- */

// TODO(stage-later, roadmap 47): PIN-wrapped AES-GCM-256 per-field crypto for
// the designated sensitive mirror columns (CNIC/B-Form, guardian phones,
// salary fields) in both mirror rows and outbox args, per 05 §10: data key
// per (device, user), dual-wrapped by a PBKDF2(310k)-derived PIN KEK and a
// server-held recovery wrap; key material cached under
// `session_cache.wrappedDataKey`. Until then these are identity passthroughs
// so call sites can wire the seam today without a crypto dependency. Never
// declare a Dexie index on a field routed through encryptSensitive.

/** Encrypt a designated-sensitive value for at-rest storage (identity today). */
export function encryptSensitive(plaintext: string): Promise<string> {
  return Promise.resolve(plaintext);
}

/** Inverse of {@link encryptSensitive} (identity today). */
export function decryptSensitive(ciphertext: string): Promise<string> {
  return Promise.resolve(ciphertext);
}
