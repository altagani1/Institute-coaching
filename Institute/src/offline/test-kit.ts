import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { newId } from "@/lib/ids";
import {
  DeviceCodeSchema,
  toRowVersionString,
  type DeviceCode,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  OfflineDb,
  offlineDbName,
  setSyncState,
} from "@/offline/db";
import { initialHlcString } from "@/offline/device";
import {
  snapshotSession,
  type SessionSnapshot,
  type SnapshotSessionInput,
} from "@/offline/session-cache";

/**
 * Shared unit-test fixtures for the offline core (fake-indexeddb). Each call
 * to {@link createTestDb} gets its own isolated `IDBFactory`, so suites never
 * share IndexedDB state. Not a test file — vitest collects `*.test.ts` only.
 */

export const TEST_DEVICE_CODE: DeviceCode = DeviceCodeSchema.parse("K7QX");

/** Deterministic base instant used by clock-injected tests. */
export const T0 = Date.parse("2026-07-26T10:00:00.000Z");

export function createTestDb(): OfflineDb {
  const name = offlineDbName({ instituteId: newId(), userId: newId() });
  return new OfflineDb(name, { indexedDB: new IDBFactory(), IDBKeyRange });
}

/** Seed the full `sync_state` a real `registerDevice` call would write. */
export async function seedRegisteredDevice(
  db: OfflineDb,
  deviceCode: DeviceCode = TEST_DEVICE_CODE,
): Promise<{ deviceId: string; deviceCode: DeviceCode }> {
  const deviceId = newId();
  await setSyncState(db, "deviceId", deviceId);
  await setSyncState(db, "deviceCode", deviceCode);
  await setSyncState(db, "scopeVersion", 1);
  await setSyncState(db, "epoch", 1);
  await setSyncState(db, "schemaVersion", CLIENT_SCHEMA_VERSION);
  await setSyncState(db, "cursor", toRowVersionString(0n));
  await setSyncState(db, "lastServerAck", 0);
  await setSyncState(db, "localReceiptSeq", 0);
  await setSyncState(db, "hlcState", initialHlcString(deviceCode));
  await setSyncState(db, "sentinel", true);
  return { deviceId, deviceCode };
}

/** Snapshot a receptionist session (grace window starts at `now`). */
export async function seedSession(
  db: OfflineDb,
  overrides: Partial<SnapshotSessionInput> = {},
  now: () => number = Date.now,
): Promise<SessionSnapshot> {
  return snapshotSession(
    db,
    {
      userId: newId(),
      instituteId: newId(),
      role: "receptionist",
      permissionsVersion: 1,
      scopeVersion: 1,
      ...overrides,
    },
    now,
  );
}
