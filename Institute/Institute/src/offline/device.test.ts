import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import { decodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import { CLIENT_SCHEMA_VERSION, getSyncState, setSyncState } from "@/offline/db";
import {
  allocateProvisionalNo,
  AUTH_TOKEN_ENDPOINT,
  deviceIdentityStorageKey,
  fetchDeviceToken,
  getDeviceIdentity,
  initialHlcString,
  REGISTER_DEVICE_ENDPOINT,
  registerDevice,
  type KeyValueStorage,
} from "@/offline/device";
import {
  createTestDb,
  seedRegisteredDevice,
  TEST_DEVICE_CODE,
} from "@/offline/test-kit";

interface RecordedCall {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function makeFetch(
  respond: (url: string, call: RecordedCall) => { status: number; body: unknown },
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const call: RecordedCall = {
      url,
      body:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as unknown)
          : undefined,
      headers: Object.fromEntries(
        Object.entries((init?.headers as Record<string, string>) ?? {}).map(
          ([key, value]) => [key.toLowerCase(), value],
        ),
      ),
    };
    calls.push(call);
    const { status, body } = respond(url, call);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { fetchImpl, calls };
}

function memoryStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function happyServer(deviceId: string) {
  return makeFetch((url) => {
    if (url === AUTH_TOKEN_ENDPOINT) {
      return {
        status: 200,
        body: {
          token: "device-jwt",
          tokenType: "Bearer",
          expiresAt: "2026-07-26T10:15:00.000Z",
        },
      };
    }
    if (url === REGISTER_DEVICE_ENDPOINT) {
      return {
        status: 200,
        body: {
          deviceId,
          deviceCode: "K7QX",
          scopeVersion: 3,
          epoch: 2,
          minSchemaVersion: 1,
        },
      };
    }
    return { status: 404, body: undefined };
  });
}

describe("registerDevice", () => {
  it("mints a token, registers, and initializes the full sync_state", async () => {
    const db = createTestDb();
    const serverDeviceId = newId();
    const { fetchImpl, calls } = happyServer(serverDeviceId);
    const storage = memoryStorage();

    const identity = await registerDevice(db, {
      platform: "android-installed",
      clientBuild: "2026.07.26-1",
      deviceName: "Front desk PC",
      fetchImpl,
      storage,
    });

    expect(identity).toEqual({
      deviceId: serverDeviceId,
      deviceCode: "K7QX",
    });
    expect(calls.map((call) => call.url)).toEqual([
      AUTH_TOKEN_ENDPOINT,
      REGISTER_DEVICE_ENDPOINT,
    ]);
    expect(calls[1]).toMatchObject({
      headers: expect.objectContaining({
        authorization: "Bearer device-jwt",
      }) as Record<string, string>,
      body: {
        platform: "android-installed",
        clientBuild: "2026.07.26-1",
        schemaVersion: CLIENT_SCHEMA_VERSION,
        deviceName: "Front desk PC",
      },
    });

    expect(await getSyncState(db, "deviceId")).toBe(serverDeviceId);
    expect(await getSyncState(db, "deviceCode")).toBe("K7QX");
    expect(await getSyncState(db, "scopeVersion")).toBe(3);
    expect(await getSyncState(db, "epoch")).toBe(2);
    expect(await getSyncState(db, "schemaVersion")).toBe(CLIENT_SCHEMA_VERSION);
    expect(await getSyncState(db, "cursor")).toBe("0");
    expect(await getSyncState(db, "lastServerAck")).toBe(0);
    expect(await getSyncState(db, "localReceiptSeq")).toBe(0);
    expect(await getSyncState(db, "sentinel")).toBe(true);
    const hlcState = await getSyncState(db, "hlcState");
    expect(decodeHlc(hlcState!)).toEqual({
      physical: 0,
      logical: 0,
      deviceId: "K7QX",
    });

    // localStorage fallback copy, namespaced per database.
    expect(
      JSON.parse(storage.map.get(deviceIdentityStorageKey(db.name))!),
    ).toEqual({ deviceId: serverDeviceId, deviceCode: "K7QX" });
  });

  it("is idempotent: an already-registered device never re-contacts the server", async () => {
    const db = createTestDb();
    const { fetchImpl, calls } = happyServer(newId());
    const first = await registerDevice(db, {
      platform: "web",
      clientBuild: "2026.07.26-1",
      fetchImpl,
      storage: null,
    });
    const second = await registerDevice(db, {
      platform: "web",
      clientBuild: "2026.07.26-1",
      fetchImpl,
      storage: null,
    });
    expect(second).toEqual(first);
    expect(calls).toHaveLength(2); // token + register, once
    expect(await getDeviceIdentity(db)).toEqual(first);
  });

  it("surfaces server error envelopes as typed AppErrors", async () => {
    const db = createTestDb();
    const { fetchImpl } = makeFetch((url) => {
      if (url === AUTH_TOKEN_ENDPOINT) {
        return {
          status: 200,
          body: {
            token: "t",
            tokenType: "Bearer",
            expiresAt: "2026-07-26T10:15:00.000Z",
          },
        };
      }
      return {
        status: 403,
        body: {
          error: {
            code: "AUTH_DEVICE_REVOKED",
            message: "This device is not registered for sync.",
            requestId: "req-1",
          },
        },
      };
    });
    await expect(
      registerDevice(db, {
        platform: "web",
        clientBuild: "1",
        fetchImpl,
        storage: null,
      }),
    ).rejects.toSatisfy(
      (error) =>
        error instanceof AppError &&
        error.code === "AUTH_DEVICE_REVOKED" &&
        error.status === 403,
    );
    expect(await getDeviceIdentity(db)).toBeUndefined();
  });

  it("restores the localStorage fallback when sync_state lost the identity but the sentinel survived", async () => {
    const db = createTestDb();
    const storage = memoryStorage();
    const oldId = newId();
    storage.setItem(
      deviceIdentityStorageKey(db.name),
      JSON.stringify({ deviceId: oldId, deviceCode: "M2ZP" }),
    );
    await setSyncState(db, "sentinel", true); // storage intact, rows lost

    const { fetchImpl, calls } = happyServer(newId());
    const identity = await registerDevice(db, {
      platform: "web",
      clientBuild: "1",
      fetchImpl,
      storage,
    });
    expect(identity).toEqual({ deviceId: oldId, deviceCode: "M2ZP" });
    expect(calls).toHaveLength(0); // no network
    expect(await getSyncState(db, "deviceId")).toBe(oldId);
    expect(decodeHlc((await getSyncState(db, "hlcState"))!).deviceId).toBe(
      "M2ZP",
    );
  });

  it("after eviction (missing sentinel) it registers a NEW device — never reuses the fallback", async () => {
    // Reusing a deviceId over a reset outbox counter would collide with the
    // server watermark and swallow mutations as skipped (sync-decision §9).
    const db = createTestDb();
    const storage = memoryStorage();
    storage.setItem(
      deviceIdentityStorageKey(db.name),
      JSON.stringify({ deviceId: newId(), deviceCode: "M2ZP" }),
    );
    const freshId = newId();
    const { fetchImpl, calls } = happyServer(freshId);

    const identity = await registerDevice(db, {
      platform: "web",
      clientBuild: "1",
      fetchImpl,
      storage,
    });
    expect(identity.deviceId).toBe(freshId);
    expect(calls).toHaveLength(2);
    expect(
      JSON.parse(storage.map.get(deviceIdentityStorageKey(db.name))!),
    ).toEqual({ deviceId: freshId, deviceCode: "K7QX" });
  });
});

describe("fetchDeviceToken", () => {
  it("binds the token to a registered deviceId when provided", async () => {
    const deviceId = newId();
    const { fetchImpl, calls } = makeFetch(() => ({
      status: 200,
      body: {
        token: "tok",
        tokenType: "Bearer",
        expiresAt: "2026-07-26T10:15:00.000Z",
      },
    }));
    const token = await fetchDeviceToken(fetchImpl, deviceId);
    expect(token.token).toBe("tok");
    expect(calls[0]).toMatchObject({
      url: AUTH_TOKEN_ENDPOINT,
      body: { deviceId },
    });
  });

  it("rejects malformed token responses", async () => {
    const { fetchImpl } = makeFetch(() => ({
      status: 200,
      body: { token: "", tokenType: "Bearer" },
    }));
    await expect(fetchDeviceToken(fetchImpl)).rejects.toThrow();
  });
});

describe("provisional numbers", () => {
  it("allocates PRV-{deviceCode}-{seq} from sync_state.localReceiptSeq", async () => {
    const db = createTestDb();
    await seedRegisteredDevice(db, TEST_DEVICE_CODE);
    expect(await allocateProvisionalNo(db)).toEqual({
      seq: 1,
      provisionalNo: "PRV-K7QX-000001",
    });
    expect(await allocateProvisionalNo(db)).toEqual({
      seq: 2,
      provisionalNo: "PRV-K7QX-000002",
    });
    expect(await getSyncState(db, "localReceiptSeq")).toBe(2);
  });

  it("refuses on an unregistered device", async () => {
    const db = createTestDb();
    await expect(allocateProvisionalNo(db)).rejects.toSatisfy(
      (error) =>
        error instanceof AppError &&
        error.code === "SYNC_DEVICE_NOT_REGISTERED",
    );
  });
});

describe("initialHlcString", () => {
  it("starts the device clock at zero, owned by the device code", () => {
    expect(initialHlcString(TEST_DEVICE_CODE)).toBe("0000000000000-0000-K7QX");
  });
});
