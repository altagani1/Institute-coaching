import { z } from "zod";
import { AppError } from "@/lib/errors";
import {
  DeviceCodeSchema,
  formatProvisionalNo,
  IsoInstantSchema,
  RegisterDeviceRequestSchema,
  RegisterDeviceResponseSchema,
  toHlcString,
  toRowVersionString,
  UuidSchema,
  WireErrorCodeSchema,
  type DeviceCode,
  type HlcString,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  getSyncState,
  hasStorageSentinel,
  setSyncState,
  type OfflineDb,
} from "@/offline/db";

/**
 * Device identity (sync-decision §5/§7, 05 §7).
 *
 * A "device" is one browser profile on one machine for one user. The
 * identity — a server-issued UUIDv7 `deviceId` plus the 4-char base32
 * `deviceCode` that prefixes provisional numbers and the HLC device
 * component — is minted ONCE by `POST /api/v1/sync/register-device` and
 * persisted in `sync_state`, with a localStorage fallback copy.
 *
 * The fallback restores identity only when `sync_state` rows were lost but
 * the storage sentinel survived (surgical corruption). A missing sentinel
 * means IndexedDB was evicted: the outbox auto-increment restarts at 1, so
 * reusing the old `deviceId` would collide with the server's
 * `last_mutation_id` watermark and silently swallow new mutations as
 * `skipped` duplicates — eviction therefore ALWAYS triggers clean
 * re-registration as a new device (sync-decision §9).
 */

export const AUTH_TOKEN_ENDPOINT = "/api/v1/auth/token";
export const REGISTER_DEVICE_ENDPOINT = "/api/v1/sync/register-device";

export interface DeviceIdentity {
  deviceId: string;
  deviceCode: DeviceCode;
}

/** Minimal localStorage surface (injectable in tests / non-DOM contexts). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/* -------------------------------------------------------------------------- *
 * HTTP plumbing (device JWT via /api/v1/auth/token, ADR-9 error envelopes)
 * -------------------------------------------------------------------------- */

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: WireErrorCodeSchema,
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string().optional(),
  }),
});

const DeviceTokenResponseSchema = z.object({
  token: z.string().min(1),
  tokenType: z.literal("Bearer"),
  expiresAt: IsoInstantSchema,
});
export type DeviceToken = z.infer<typeof DeviceTokenResponseSchema>;

function defaultFetch(): typeof fetch {
  return (...args: Parameters<typeof fetch>) => globalThis.fetch(...args);
}

function toAppError(payload: unknown, status: number, url: string): AppError {
  const parsed = ErrorEnvelopeSchema.safeParse(payload);
  if (parsed.success) {
    return new AppError(parsed.data.error.code, parsed.data.error.message, status, {
      details: parsed.data.error.details,
    });
  }
  return new AppError(
    "SYNC_HTTP_ERROR",
    `Sync request to ${url} failed with status ${status}.`,
    status,
  );
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = undefined;
  }
  if (!response.ok) throw toAppError(payload, response.status, url);
  return payload;
}

/**
 * Exchange the Auth.js session cookie for a short-lived device bearer JWT
 * (04 §1.6). Pass `deviceId` once registered so the token is device-bound.
 */
export async function fetchDeviceToken(
  fetchImpl: typeof fetch = defaultFetch(),
  deviceId?: string,
): Promise<DeviceToken> {
  const payload = await postJson(
    fetchImpl,
    AUTH_TOKEN_ENDPOINT,
    deviceId === undefined ? {} : { deviceId },
  );
  return DeviceTokenResponseSchema.parse(payload);
}

/* -------------------------------------------------------------------------- *
 * Identity persistence
 * -------------------------------------------------------------------------- */

const StoredIdentitySchema = z.object({
  deviceId: UuidSchema,
  deviceCode: DeviceCodeSchema,
});

/** Namespaced per database name (which encodes institute + user). */
export function deviceIdentityStorageKey(dbName: string): string {
  return `${dbName}::device-identity`;
}

function defaultStorage(): KeyValueStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // Some privacy modes throw on any localStorage access.
    return undefined;
  }
}

function readFallbackIdentity(
  dbName: string,
  storage: KeyValueStorage,
): DeviceIdentity | undefined {
  const raw = storage.getItem(deviceIdentityStorageKey(dbName));
  if (raw === null) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  const parsed = StoredIdentitySchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

function writeFallbackIdentity(
  dbName: string,
  storage: KeyValueStorage,
  identity: DeviceIdentity,
): void {
  try {
    storage.setItem(
      deviceIdentityStorageKey(dbName),
      JSON.stringify(identity),
    );
  } catch {
    // Quota/privacy failures are non-fatal: sync_state is the primary store.
  }
}

/** Initial persisted HLC clock state: zero clock owned by the device code. */
export function initialHlcString(deviceCode: DeviceCode): HlcString {
  return toHlcString({ physical: 0, logical: 0, deviceId: deviceCode });
}

/** The registered identity from `sync_state`, if any. */
export async function getDeviceIdentity(
  db: OfflineDb,
): Promise<DeviceIdentity | undefined> {
  const [deviceId, deviceCode] = await Promise.all([
    getSyncState(db, "deviceId"),
    getSyncState(db, "deviceCode"),
  ]);
  return deviceId !== undefined && deviceCode !== undefined
    ? { deviceId, deviceCode }
    : undefined;
}

/* -------------------------------------------------------------------------- *
 * Registration
 * -------------------------------------------------------------------------- */

export interface RegisterDeviceInput {
  /** Free-form platform descriptor, e.g. `'android-installed'`. */
  platform: string;
  /** App build id (= `SW_BUILD`), e.g. `'2026.07.26-1'`. */
  clientBuild: string;
  /** Optional human label for the admin device dashboard. */
  deviceName?: string;
  fetchImpl?: typeof fetch;
  /** `null` disables the localStorage fallback entirely. */
  storage?: KeyValueStorage | null;
}

/**
 * Idempotent device registration (online required; first login on a device).
 *
 * 1. Already registered (`sync_state`) → returns the stored identity.
 * 2. `sync_state` identity lost but sentinel intact and a localStorage
 *    fallback exists → restores the fallback (no network).
 * 3. Otherwise: mint a device JWT, `POST /api/v1/sync/register-device`, and
 *    initialize the full `sync_state` singleton in one transaction —
 *    identity, `scopeVersion`/`epoch`, cursor `"0"`, HLC clock state,
 *    `localReceiptSeq` 0 and the eviction sentinel.
 */
export async function registerDevice(
  db: OfflineDb,
  input: RegisterDeviceInput,
): Promise<DeviceIdentity> {
  const existing = await getDeviceIdentity(db);
  if (existing !== undefined) return existing;

  const storage =
    input.storage === null ? undefined : (input.storage ?? defaultStorage());

  if (storage !== undefined && (await hasStorageSentinel(db))) {
    const fallback = readFallbackIdentity(db.name, storage);
    if (fallback !== undefined) {
      await db.transaction("rw", db.sync_state, async () => {
        await setSyncState(db, "deviceId", fallback.deviceId);
        await setSyncState(db, "deviceCode", fallback.deviceCode);
        if ((await getSyncState(db, "hlcState")) === undefined) {
          await setSyncState(db, "hlcState", initialHlcString(fallback.deviceCode));
        }
      });
      return fallback;
    }
  }

  const fetchImpl = input.fetchImpl ?? defaultFetch();
  const { token } = await fetchDeviceToken(fetchImpl);
  const request = RegisterDeviceRequestSchema.parse({
    platform: input.platform,
    clientBuild: input.clientBuild,
    schemaVersion: CLIENT_SCHEMA_VERSION,
    ...(input.deviceName === undefined
      ? {}
      : { deviceName: input.deviceName }),
  });
  const payload = await postJson(fetchImpl, REGISTER_DEVICE_ENDPOINT, request, {
    authorization: `Bearer ${token}`,
  });
  const response = RegisterDeviceResponseSchema.parse(payload);

  await db.transaction("rw", db.sync_state, async () => {
    await setSyncState(db, "deviceId", response.deviceId);
    await setSyncState(db, "deviceCode", response.deviceCode);
    await setSyncState(db, "scopeVersion", response.scopeVersion);
    await setSyncState(db, "epoch", response.epoch);
    await setSyncState(db, "schemaVersion", CLIENT_SCHEMA_VERSION);
    await setSyncState(db, "cursor", toRowVersionString(0n));
    await setSyncState(db, "lastServerAck", 0);
    await setSyncState(db, "localReceiptSeq", 0);
    await setSyncState(db, "hlcState", initialHlcString(response.deviceCode));
    await setSyncState(db, "sentinel", true);
  });

  const identity: DeviceIdentity = {
    deviceId: response.deviceId,
    deviceCode: response.deviceCode,
  };
  if (storage !== undefined) {
    writeFallbackIdentity(db.name, storage, identity);
  }
  return identity;
}

/* -------------------------------------------------------------------------- *
 * Provisional business numbers (sync-decision §6)
 * -------------------------------------------------------------------------- */

/**
 * Allocate the next `PRV-{deviceCode}-{seq}` provisional number from
 * `sync_state.localReceiptSeq`. Call inside an enqueue transaction (the
 * fees module composes this with `enqueueMutation`'s optimistic callback) so
 * the sequence advance is atomic with the payment capture.
 */
export async function allocateProvisionalNo(
  db: OfflineDb,
): Promise<{ seq: number; provisionalNo: string }> {
  return db.transaction("rw", db.sync_state, async () => {
    const deviceCode = await getSyncState(db, "deviceCode");
    if (deviceCode === undefined) {
      throw new AppError(
        "SYNC_DEVICE_NOT_REGISTERED",
        "This device has not been registered for sync.",
        409,
      );
    }
    const seq = ((await getSyncState(db, "localReceiptSeq")) ?? 0) + 1;
    await setSyncState(db, "localReceiptSeq", seq);
    return { seq, provisionalNo: formatProvisionalNo(deviceCode, seq) };
  });
}
