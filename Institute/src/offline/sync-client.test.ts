import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ErrorCode } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  BootstrapRequestSchema,
  MUTATION_TYPES,
  mutationType,
  PullRequestSchema,
  PushRequestSchema,
  toHlcString,
  toRowVersionString,
  type ControlBlock,
  type PullRequest,
  type PushRequest,
  type PushResult,
  type SyncRow,
} from "@/lib/sync-protocol";
import {
  CLIENT_SCHEMA_VERSION,
  getSyncState,
  MIRROR_TABLE_NAMES,
  OfflineDb,
  offlineDbName,
  setSyncState,
} from "@/offline/db";
import { enqueueMutation, outboxCounts } from "@/offline/outbox";
import { registerMutation } from "@/offline/mutation-registry";
import {
  CLIENT_ROLE_BUCKETS,
  clientBucketTables,
  computeEngineBackoffMs,
  registerAckApplier,
  SyncClient,
  type SyncClientEvent,
  type SyncClientOptions,
} from "@/offline/sync-client";
import { createTestDb, seedRegisteredDevice, seedSession, T0 } from "@/offline/test-kit";
// Contract pin: the client bucket list must equal the server's normative
// role buckets intersected with the Dexie mirror stores (boundaries lint is
// off for tests — this cross-layer import is the point).
import { bucketTablesForRole } from "@/server/services/sync/buckets";

/* -------------------------------------------------------------------------- *
 * Wire fixtures — msw handlers parse every request with the protocol schemas
 * (contract enforcement: a malformed engine request fails the test).
 * -------------------------------------------------------------------------- */

const ORIGIN = "http://erp.test";
const TOKEN_URL = `${ORIGIN}/api/v1/auth/token`;
const REGISTER_URL = `${ORIGIN}/api/v1/sync/register-device`;
const PUSH_URL = `${ORIGIN}/api/v1/sync/push`;
const PULL_URL = `${ORIGIN}/api/v1/sync/pull`;
const BOOTSTRAP_URL = `${ORIGIN}/api/v1/sync/bootstrap`;

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

/** Maps the engine's relative endpoint paths onto the msw origin. */
const originFetch: typeof fetch = (input, init) =>
  globalThis.fetch(new URL(urlOf(input), ORIGIN), init);

const CONTROL_NONE: ControlBlock = { killSwitch: "none" };
const SERVER_HLC = toHlcString({ physical: T0, logical: 0, deviceId: "SRVR" });

let tokenSeq = 0;
const tokenHandler = http.post(TOKEN_URL, () => {
  tokenSeq += 1;
  return HttpResponse.json({
    token: `tok-${tokenSeq}`,
    tokenType: "Bearer",
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  });
});

const server = setupServer(tokenHandler);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  tokenSeq = 0;
  vi.useRealTimers();
});
afterAll(() => server.close());

function envelope(code: ErrorCode, message: string, details?: unknown) {
  return {
    error: { code, message, ...(details === undefined ? {} : { details }), requestId: "req-test" },
  };
}

function pushResponse(overrides: {
  lastMutationId: number;
  results: PushResult[];
  minSchemaVersion?: number;
  minClientBuild?: string;
  control?: ControlBlock;
}) {
  return {
    lastMutationId: overrides.lastMutationId,
    minSchemaVersion: overrides.minSchemaVersion ?? 1,
    minClientBuild: overrides.minClientBuild ?? "0",
    results: overrides.results,
    control: overrides.control ?? CONTROL_NONE,
  };
}

function pullResponse(overrides: {
  cursor: string;
  hasMore?: boolean;
  scopeVersion?: number;
  epoch?: number;
  resetBuckets?: string[];
  lastMutationId?: number;
  changes?: Record<string, SyncRow[]>;
  control?: ControlBlock;
}) {
  return {
    cursor: overrides.cursor,
    hasMore: overrides.hasMore ?? false,
    scopeVersion: overrides.scopeVersion ?? 1,
    epoch: overrides.epoch ?? 1,
    resetBuckets: overrides.resetBuckets ?? [],
    lastMutationId: overrides.lastMutationId ?? 0,
    changes: overrides.changes ?? {},
    serverTime: new Date().toISOString(),
    control: overrides.control ?? CONTROL_NONE,
  };
}

function canonicalRow(
  id: string,
  rowVersion: string,
  extra: Record<string, unknown> = {},
): SyncRow {
  return {
    id,
    institute_id: newId(),
    version: 1,
    row_version: rowVersion,
    hlc: SERVER_HLC,
    ...extra,
  } as SyncRow;
}

function makeClient(
  db: OfflineDb,
  overrides: Partial<SyncClientOptions> = {},
): { client: SyncClient; events: SyncClientEvent[] } {
  const events: SyncClientEvent[] = [];
  const client = new SyncClient(db, {
    clientBuild: "2026.07.26-1",
    platform: "test",
    fetchImpl: originFetch,
    locks: null,
    connectivityTarget: null,
    visibilityTarget: null,
    isOnline: () => true,
    isVisible: () => true,
    onEvent: (event) => events.push(event),
    random: () => 0,
    ...overrides,
  });
  return { client, events };
}

async function seededDb(): Promise<OfflineDb> {
  const db = createTestDb();
  await seedRegisteredDevice(db);
  await seedSession(db);
  return db;
}

async function enqueueClassCreate(
  db: OfflineDb,
  name = "Class 9",
): Promise<{ mutationId: number; rowId: string }> {
  const rowId = newId();
  const enqueued = await enqueueMutation(db, {
    type: MUTATION_TYPES.masterCreate,
    args: { table: "classes", id: rowId, data: { name } },
    entityIds: [rowId],
  });
  return { mutationId: enqueued.mutationId, rowId };
}

/** Drain pending real-async work (fake-indexeddb uses real setImmediate). */
async function flushAsync(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/* -------------------------------------------------------------------------- *
 * Test-only payment mutation (effects application + debounce bypass)
 * -------------------------------------------------------------------------- */

const FEES_RECORD_PAYMENT = mutationType("fees.recordPayment");

registerMutation({
  type: FEES_RECORD_PAYMENT,
  opSchema: 1,
  argsSchema: z.object({ paymentId: z.uuidv7(), amountPaisa: z.string() }),
  optimisticApply: async (tx, args, ctx) => {
    await tx.table("fee_payments").put({
      id: args.paymentId,
      amount_paisa: args.amountPaisa,
      _pending: true,
      _hlc: ctx.hlc,
    });
  },
});

registerAckApplier(FEES_RECORD_PAYMENT, async (db, entry, result) => {
  const args = entry.args as { paymentId: string };
  const receiptNo = result.effects?.["receiptNo"];
  await db.fee_payments
    .where(":id")
    .equals(args.paymentId)
    .modify((row) => {
      if (typeof receiptNo === "string") row["receipt_no"] = receiptNo;
      delete row._pending;
      delete row._hlc;
    });
});

/* -------------------------------------------------------------------------- *
 * Suites
 * -------------------------------------------------------------------------- */

describe("client role buckets", () => {
  it("pins the client bucket lists to the server's normative table (∩ mirror stores)", () => {
    const mirror = new Set<string>(MIRROR_TABLE_NAMES);
    for (const role of ["admin", "teacher", "receptionist"] as const) {
      const serverList = bucketTablesForRole(role).filter((table) =>
        mirror.has(table),
      );
      expect(new Set(clientBucketTables(role))).toEqual(new Set(serverList));
    }
  });

  it("admin bucket is the full mirror", () => {
    expect(CLIENT_ROLE_BUCKETS.admin).toEqual(MIRROR_TABLE_NAMES);
  });
});

describe("engine backoff schedule", () => {
  it("doubles from 5s and caps at 5 minutes", () => {
    const zero = () => 0;
    expect(computeEngineBackoffMs(0, zero)).toBe(5_000);
    expect(computeEngineBackoffMs(1, zero)).toBe(10_000);
    expect(computeEngineBackoffMs(2, zero)).toBe(20_000);
    expect(computeEngineBackoffMs(5, zero)).toBe(160_000);
    expect(computeEngineBackoffMs(6, zero)).toBe(300_000);
    expect(computeEngineBackoffMs(12, zero)).toBe(300_000);
  });
});

describe("happy path (enqueue → push applied → pull reflects)", () => {
  it("drains the outbox, applies the canonical pull page and persists the cursor", async () => {
    const db = await seededDb();
    const { rowId, mutationId } = await enqueueClassCreate(db);

    // Optimistic row is in place before any network traffic.
    const optimistic = await db.classes.get(rowId);
    expect(optimistic?._pending).toBe(true);

    let pushRequest: PushRequest | undefined;
    server.use(
      http.post(PUSH_URL, async ({ request }) => {
        expect(request.headers.get("authorization")).toMatch(/^Bearer tok-/);
        pushRequest = PushRequestSchema.parse(await request.json());
        return HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [
              {
                mutationId,
                status: "applied",
                effects: { rowVersions: ["101"] },
              },
            ],
          }),
        );
      }),
      http.post(PULL_URL, async ({ request }) => {
        const body = PullRequestSchema.parse(await request.json());
        return HttpResponse.json(
          pullResponse({
            cursor: "101",
            lastMutationId: mutationId,
            scopeVersion: body.scopeVersion,
            epoch: body.epoch,
            changes: {
              classes: [canonicalRow(rowId, "101", { name: "Class 9" })],
            },
          }),
        );
      }),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();

    expect(result).toEqual({ status: "synced", pushed: 1, pulledPages: 1 });
    expect(pushRequest?.mutations).toHaveLength(1);
    expect(pushRequest?.schemaVersion).toBe(CLIENT_SCHEMA_VERSION);

    // Outbox drained; watermark recorded.
    expect(await outboxCounts(db)).toEqual({
      pending: 0,
      inflight: 0,
      parked: 0,
      dead: 0,
    });
    expect(await getSyncState(db, "lastServerAck")).toBe(mutationId);

    // Canonical row replaced the optimistic one; cursor + lastSyncAt persist.
    const canonical = await db.classes.get(rowId);
    expect(canonical?._pending).toBeUndefined();
    expect(canonical?.row_version).toBe("101");
    expect(await getSyncState(db, "cursor")).toBe("101");
    expect(await getSyncState(db, "lastSyncAt")).toBeDefined();
    expect(client.getSnapshot().state).toBe("idle");
    expect(client.getSnapshot().lastSyncAt).toBeDefined();
  });
});

describe("sequence-gap recovery", () => {
  it("prunes below the server's expected watermark and resends from it", async () => {
    const db = await seededDb();
    await enqueueClassCreate(db, "A");
    await enqueueClassCreate(db, "B");
    const third = await enqueueClassCreate(db, "C");

    const pushBodies: PushRequest[] = [];
    server.use(
      http.post(PUSH_URL, async ({ request }) => {
        const body = PushRequestSchema.parse(await request.json());
        pushBodies.push(body);
        if (pushBodies.length === 1) {
          // Server already holds 1..2 (acks were lost); expected = 3.
          return HttpResponse.json(
            envelope("SYNC_SEQUENCE_GAP", "gap", { expected: 3 }),
            { status: 409 },
          );
        }
        return HttpResponse.json(
          pushResponse({
            lastMutationId: third.mutationId,
            results: [{ mutationId: third.mutationId, status: "applied" }],
          }),
        );
      }),
      http.post(PULL_URL, () =>
        HttpResponse.json(pullResponse({ cursor: "50", lastMutationId: 3 })),
      ),
    );

    const { client, events } = makeClient(db);
    const result = await client.syncNow();

    expect(result.status).toBe("synced");
    expect(pushBodies[0]?.mutations.map((m) => m.mutationId)).toEqual([1, 2, 3]);
    expect(pushBodies[1]?.mutations.map((m) => m.mutationId)).toEqual([3]);
    expect(events).toContainEqual({ type: "gap-recovered", expected: 3 });
    expect(await db.outbox.count()).toBe(0);
  });
});

describe("426 upgrade gate", () => {
  it("enters blocked, persists the flag, keeps the outbox and freezes new writes", async () => {
    const db = await seededDb();
    await enqueueClassCreate(db);
    let pushCalls = 0;
    server.use(
      http.post(PUSH_URL, () => {
        pushCalls += 1;
        return HttpResponse.json(
          envelope("SYNC_UPGRADE_REQUIRED", "update required", {
            minSchemaVersion: CLIENT_SCHEMA_VERSION + 1,
          }),
          { status: 426 },
        );
      }),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("blocked");
    expect(client.getSnapshot().state).toBe("blocked");
    expect(await getSyncState(db, "upgradeRequired")).toEqual({
      minSchemaVersion: CLIENT_SCHEMA_VERSION + 1,
    });

    // Outbox intact: the inflight entry returned to pending.
    expect(await db.outbox.count()).toBe(1);
    expect((await db.outbox.toArray())[0]?.status).toBe("pending");

    // New writes freeze (§8) while the gate is unsatisfied…
    await expect(enqueueClassCreate(db)).rejects.toMatchObject({
      code: "SYNC_UPGRADE_REQUIRED",
    });

    // …and a re-run short-circuits without any network traffic.
    const again = await client.syncNow();
    expect(again.status).toBe("blocked");
    expect(pushCalls).toBe(1);
  });

  it("lifts the persisted gate once the client satisfies it, then pushes the frozen queue", async () => {
    const db = await seededDb();
    const { mutationId } = await enqueueClassCreate(db);
    await setSyncState(db, "upgradeRequired", { minSchemaVersion: 1 });

    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [{ mutationId, status: "applied" }],
          }),
        ),
      ),
      http.post(PULL_URL, () =>
        HttpResponse.json(pullResponse({ cursor: "10", lastMutationId: mutationId })),
      ),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");
    expect(await getSyncState(db, "upgradeRequired")).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
  });

  it("treats a 200 response whose minSchemaVersion outgrew the client as the same gate", async () => {
    const db = await seededDb();
    const { mutationId } = await enqueueClassCreate(db);
    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [{ mutationId, status: "applied" }],
            minSchemaVersion: CLIENT_SCHEMA_VERSION + 1,
          }),
        ),
      ),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("blocked");
    expect(await getSyncState(db, "upgradeRequired")).toEqual({
      minSchemaVersion: CLIENT_SCHEMA_VERSION + 1,
    });
    // The batch WAS applied server-side and pruned before the gate tripped.
    expect(await db.outbox.count()).toBe(0);
  });
});

describe("backoff on transient failures", () => {
  it("schedules exponential retries (5s → 10s), then succeeds and resets", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const db = await seededDb();

    let pullCalls = 0;
    let failing = true;
    const stub: typeof fetch = (input) => {
      const url = urlOf(input);
      if (url.endsWith("/api/v1/auth/token")) {
        return Promise.resolve(
          Response.json({
            token: "tok-stub",
            tokenType: "Bearer",
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          }),
        );
      }
      if (url.endsWith("/api/v1/sync/pull")) {
        pullCalls += 1;
        if (failing) {
          return Promise.resolve(
            Response.json(envelope("INT_UNEXPECTED", "boom"), { status: 500 }),
          );
        }
        return Promise.resolve(Response.json(pullResponse({ cursor: "0" })));
      }
      return Promise.reject(new Error(`unexpected `));
    };

    const { client } = makeClient(db, { fetchImpl: stub });

    const first = await client.syncNow();
    expect(first.status).toBe("backoff");
    expect(client.getSnapshot().state).toBe("backoff");
    expect(client.getSnapshot().attempts).toBe(1);
    const wait1 =
      Date.parse(client.getSnapshot().nextAttemptAt ?? "") - Date.now();
    expect(wait1).toBeGreaterThan(4_500);
    expect(wait1).toBeLessThanOrEqual(5_000);

    // The backoff timer fires the retry, which fails again and doubles.
    await vi.advanceTimersByTimeAsync(5_000);
    await flushAsync();
    expect(pullCalls).toBe(2);
    expect(client.getSnapshot().attempts).toBe(2);
    const wait2 =
      Date.parse(client.getSnapshot().nextAttemptAt ?? "") - Date.now();
    expect(wait2).toBeGreaterThan(9_500);
    expect(wait2).toBeLessThanOrEqual(10_000);

    // Recovery clears the counter and the schedule.
    failing = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await flushAsync();
    expect(pullCalls).toBe(3);
    expect(client.getSnapshot().state).toBe("idle");
    expect(client.getSnapshot().attempts).toBe(0);
    expect(client.getSnapshot().nextAttemptAt).toBeUndefined();
  });
});

describe("device JWT lifecycle", () => {
  it("refreshes once on 401 and retries the request", async () => {
    const db = await seededDb();
    const { mutationId } = await enqueueClassCreate(db);

    server.use(
      http.post(PUSH_URL, ({ request }) => {
        if (request.headers.get("authorization") === "Bearer tok-1") {
          return HttpResponse.json(
            envelope("AUTH_UNAUTHENTICATED", "token expired"),
            { status: 401 },
          );
        }
        return HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [{ mutationId, status: "applied" }],
          }),
        );
      }),
      http.post(PULL_URL, () =>
        HttpResponse.json(pullResponse({ cursor: "5", lastMutationId: mutationId })),
      ),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");
    expect(tokenSeq).toBe(2); // initial mint + one refresh
  });

  it("lands in unauthenticated when the refresh does not help", async () => {
    const db = await seededDb();
    await enqueueClassCreate(db);
    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(envelope("AUTH_UNAUTHENTICATED", "nope"), {
          status: 401,
        }),
      ),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("unauthenticated");
    expect(client.getSnapshot().state).toBe("unauthenticated");
    // Outbox intact for the post-re-auth push.
    expect((await db.outbox.toArray())[0]?.status).toBe("pending");
  });

  it("purges local data on SYNC_DEVICE_REVOKED", async () => {
    const factory = new IDBFactory();
    const name = offlineDbName({ instituteId: newId(), userId: newId() });
    const db = new OfflineDb(name, { indexedDB: factory, IDBKeyRange });
    await seedRegisteredDevice(db);
    await seedSession(db);
    await enqueueClassCreate(db);

    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(envelope("SYNC_DEVICE_REVOKED", "revoked"), {
          status: 401,
        }),
      ),
    );

    const { client, events } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("revoked");
    expect(events).toContainEqual({ type: "revoked" });
    expect(client.getSnapshot().state).toBe("unauthenticated");

    // The database was wiped: a re-open sees a virgin store (no sentinel).
    const reopened = new OfflineDb(name, { indexedDB: factory, IDBKeyRange });
    expect(await getSyncState(reopened, "sentinel")).toBeUndefined();
    expect(await reopened.outbox.count()).toBe(0);
  });
});

describe("push result handling", () => {
  it("applies ack effects to the mirror (receipt hot-swap seam)", async () => {
    const db = await seededDb();
    const paymentId = newId();
    const enqueued = await enqueueMutation(db, {
      type: FEES_RECORD_PAYMENT,
      args: { paymentId, amountPaisa: "350000" },
      entityIds: [paymentId],
    });

    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: enqueued.mutationId,
            results: [
              {
                mutationId: enqueued.mutationId,
                status: "applied",
                effects: { receiptNo: "RCP-2026-000891", rowVersions: ["77"] },
              },
            ],
          }),
        ),
      ),
      // Ack-lost window: the pull does NOT deliver the canonical row yet —
      // the ack applier alone must surface the official number.
      http.post(PULL_URL, () =>
        HttpResponse.json(
          pullResponse({ cursor: "0", lastMutationId: enqueued.mutationId }),
        ),
      ),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");

    const row = await db.fee_payments.get(paymentId);
    expect(row?.["receipt_no"]).toBe("RCP-2026-000891");
    expect(row?._pending).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
  });

  it("treats held as delivered: pruned, surfaced, never dead-lettered", async () => {
    const db = await seededDb();
    const { mutationId, rowId } = await enqueueClassCreate(db);
    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [
              {
                mutationId,
                status: "held",
                reason: "FEE_POSSIBLE_DUPLICATE",
              },
            ],
          }),
        ),
      ),
      http.post(PULL_URL, () =>
        HttpResponse.json(pullResponse({ cursor: "0", lastMutationId: mutationId })),
      ),
    );

    const { client, events } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");
    expect(events).toContainEqual({
      type: "held",
      mutationId,
      reason: "FEE_POSSIBLE_DUPLICATE",
      entityIds: [rowId],
    });
    expect(await outboxCounts(db)).toEqual({
      pending: 0,
      inflight: 0,
      parked: 0,
      dead: 0,
    });
  });

  it("dead-letters rejected mutations and their parked chain", async () => {
    const db = await seededDb();
    const entityId = newId();
    const first = await enqueueMutation(db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "classes",
        id: entityId,
        baseVersion: 1,
        changedFields: { name: "X" },
      },
      entityIds: [entityId],
    });
    const second = await enqueueMutation(db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "classes",
        id: entityId,
        baseVersion: 1,
        changedFields: { name: "Y" },
      },
      entityIds: [entityId],
    });

    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: second.mutationId,
            results: [
              {
                mutationId: first.mutationId,
                status: "rejected",
                error: { code: "PERM_FORBIDDEN", message: "not allowed" },
              },
              {
                mutationId: second.mutationId,
                status: "rejected",
                error: { code: "SYNC_PARKED", message: "parked behind a dead letter" },
              },
            ],
          }),
        ),
      ),
      http.post(PULL_URL, () =>
        HttpResponse.json(
          pullResponse({ cursor: "0", lastMutationId: second.mutationId }),
        ),
      ),
    );

    const { client, events } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");
    expect(await db.outbox.count()).toBe(0);
    expect(await db.outbox_dead.count()).toBe(2);
    const dead = await db.outbox_dead.toArray();
    expect(dead.map((d) => d.error.code).sort()).toEqual([
      "PERM_FORBIDDEN",
      "SYNC_PARKED",
    ]);
    expect(
      events.filter((event) => event.type === "rejected"),
    ).toHaveLength(2);

    // The poison chain now parks anything new touching the same entity.
    const parked = await enqueueMutation(db, {
      type: MUTATION_TYPES.masterUpdate,
      args: {
        table: "classes",
        id: entityId,
        baseVersion: 1,
        changedFields: { name: "Z" },
      },
      entityIds: [entityId],
    });
    expect(parked.status).toBe("parked");
  });
});

describe("scope and epoch resets", () => {
  it("drops + re-bootstraps only the listed buckets on a scopeVersion bump", async () => {
    const db = await seededDb();
    await setSyncState(db, "cursor", toRowVersionString(100n));
    const staleClassId = newId();
    const keptStudentId = newId();
    await db.classes.put({ id: staleClassId, name: "Stale" });
    await db.students.put({ id: keptStudentId, full_name: "Kept" });

    const freshClassId = newId();
    const pullBodies: PullRequest[] = [];
    server.use(
      http.post(PULL_URL, async ({ request }) => {
        const body = PullRequestSchema.parse(await request.json());
        pullBodies.push(body);
        if (pullBodies.length === 1) {
          // Stale scope: reset list is the role's bucket superset — including
          // a server-only table the mirror does not know (skipped safely).
          return HttpResponse.json(
            pullResponse({
              cursor: body.cursor,
              scopeVersion: 2,
              resetBuckets: ["classes", "finance_periods"],
            }),
          );
        }
        return HttpResponse.json(
          pullResponse({ cursor: "130", scopeVersion: 2 }),
        );
      }),
      http.post(BOOTSTRAP_URL, async ({ request }) => {
        const body = BootstrapRequestSchema.parse(await request.json());
        expect(body.table).toBe("classes");
        return HttpResponse.json({
          table: body.table,
          page: body.page,
          rows: [canonicalRow(freshClassId, "120", { name: "Fresh" })],
          hasMore: false,
          startCursor: "115",
          scopeVersion: 2,
          epoch: 1,
          serverTime: new Date().toISOString(),
        });
      }),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");

    // classes swapped wholesale; other tables untouched.
    expect(await db.classes.get(staleClassId)).toBeUndefined();
    expect((await db.classes.get(freshClassId))?.["name"]).toBe("Fresh");
    expect(await db.students.get(keptStudentId)).toBeDefined();

    expect(await getSyncState(db, "scopeVersion")).toBe(2);
    expect(await getSyncState(db, "pendingResetBuckets")).toEqual([]);
    // Cursor was NOT reset (un-listed tables already consumed deltas ≤ 100);
    // it advanced with the post-reset delta page.
    expect(await getSyncState(db, "cursor")).toBe("130");
    expect(pullBodies[1]?.scopeVersion).toBe(2);
  });

  it("wipes the whole mirror and re-bootstraps every bucket on an epoch bump", async () => {
    const db = await seededDb();
    await setSyncState(db, "cursor", toRowVersionString(100n));
    const staleStudent = newId();
    const staleClass = newId();
    await db.students.put({ id: staleStudent, full_name: "Stale" });
    await db.classes.put({ id: staleClass, name: "Stale" });

    const freshClassId = newId();
    const pullBodies: PullRequest[] = [];
    const bootstrappedTables = new Set<string>();
    server.use(
      http.post(PULL_URL, async ({ request }) => {
        const body = PullRequestSchema.parse(await request.json());
        pullBodies.push(body);
        if (pullBodies.length === 1) {
          return HttpResponse.json(
            pullResponse({
              cursor: body.cursor,
              epoch: 2,
              resetBuckets: [...bucketTablesForRole("receptionist")],
            }),
          );
        }
        return HttpResponse.json(pullResponse({ cursor: "130", epoch: 2 }));
      }),
      http.post(BOOTSTRAP_URL, async ({ request }) => {
        const body = BootstrapRequestSchema.parse(await request.json());
        bootstrappedTables.add(body.table);
        return HttpResponse.json({
          table: body.table,
          page: body.page,
          rows:
            body.table === "classes"
              ? [canonicalRow(freshClassId, "110", { name: "Fresh" })]
              : [],
          hasMore: false,
          startCursor: "105",
          scopeVersion: 1,
          epoch: 2,
          serverTime: new Date().toISOString(),
        });
      }),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");

    // Full wipe: both stale rows gone, bootstrap row present.
    expect(await db.students.get(staleStudent)).toBeUndefined();
    expect(await db.classes.get(staleClass)).toBeUndefined();
    expect((await db.classes.get(freshClassId))?.["name"]).toBe("Fresh");

    // Every receptionist bucket was bootstrapped.
    expect(bootstrappedTables).toEqual(
      new Set(clientBucketTables("receptionist")),
    );
    expect(await getSyncState(db, "epoch")).toBe(2);
    // Cursor re-anchored on the snapshot start, then the delta page.
    expect(pullBodies[1]?.cursor).toBe("105");
    expect(await getSyncState(db, "cursor")).toBe("130");
  });
});

describe("kill switch control", () => {
  it("pause-sync stops the loops after the response and probes for the all-clear", async () => {
    const db = await seededDb();
    const { mutationId } = await enqueueClassCreate(db);
    let pullCalls = 0;
    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [{ mutationId, status: "applied" }],
            control: { killSwitch: "pause-sync", message: "Maintenance" },
          }),
        ),
      ),
      http.post(PULL_URL, async ({ request }) => {
        const body = PullRequestSchema.parse(await request.json());
        pullCalls += 1;
        return HttpResponse.json(
          pullResponse({ cursor: body.cursor, lastMutationId: mutationId }),
        );
      }),
    );

    const { client } = makeClient(db);
    const first = await client.syncNow();
    expect(first).toEqual({ status: "skipped", reason: "paused" });
    expect(client.getSnapshot().state).toBe("paused");
    expect(client.getSnapshot().killSwitchMessage).toBe("Maintenance");
    expect(pullCalls).toBe(0); // loops stopped before the pull phase
    expect(await getSyncState(db, "killSwitch")).toEqual({
      level: "pause-sync",
      message: "Maintenance",
    });

    // Next trigger probes the control block; server has lifted the switch.
    const second = await client.syncNow();
    expect(second.status).toBe("synced");
    expect(pullCalls).toBe(2); // probe + real pull page
    expect(await getSyncState(db, "killSwitch")).toEqual({ level: "none" });
  });

  it("freeze-writes keeps syncing but blocks new enqueues", async () => {
    const db = await seededDb();
    const { mutationId } = await enqueueClassCreate(db);
    server.use(
      http.post(PUSH_URL, () =>
        HttpResponse.json(
          pushResponse({
            lastMutationId: mutationId,
            results: [{ mutationId, status: "applied" }],
            control: { killSwitch: "freeze-writes", message: "Stop the bleeding" },
          }),
        ),
      ),
      // The control block rides EVERY response (05 §6.4) — the pull carries
      // the same switch until ops lifts it.
      http.post(PULL_URL, () =>
        HttpResponse.json(
          pullResponse({
            cursor: "9",
            lastMutationId: mutationId,
            control: { killSwitch: "freeze-writes", message: "Stop the bleeding" },
          }),
        ),
      ),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced"); // queue drained, pull ran
    expect(client.getSnapshot().killSwitch).toBe("freeze-writes");
    await expect(enqueueClassCreate(db)).rejects.toMatchObject({
      code: "SYNC_WRITES_FROZEN",
    });
  });
});

describe("offline-auth gating", () => {
  it("skips without network when no session snapshot exists", async () => {
    const db = createTestDb();
    await seedRegisteredDevice(db);
    const { client } = makeClient(db, {
      fetchImpl: () => Promise.reject(new Error("network must not be touched")),
    });
    const result = await client.syncNow();
    expect(result).toEqual({ status: "skipped", reason: "no-session" });
    expect(client.getSnapshot().state).toBe("unauthenticated");
    expect(client.getSnapshot().accessMode).toBe("none");
  });

  it("blocks pushes in capture-only mode (grace lapsed)", async () => {
    const db = createTestDb();
    await seedRegisteredDevice(db);
    await seedSession(db, {}, () => T0);
    const fifteenDaysLater = T0 + 15 * 24 * 60 * 60 * 1_000;
    const { client } = makeClient(db, {
      now: () => fifteenDaysLater,
      fetchImpl: () => Promise.reject(new Error("network must not be touched")),
    });
    const result = await client.syncNow();
    expect(result).toEqual({ status: "skipped", reason: "capture-only" });
    expect(client.getSnapshot().accessMode).toBe("capture-only");
  });
});

describe("triggers", () => {
  it("debounces post-enqueue runs 5s; payment-class bypasses immediately", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const db = await seededDb();
    let pullCalls = 0;
    const stub: typeof fetch = (input) => {
      const url = urlOf(input);
      if (url.endsWith("/api/v1/auth/token")) {
        return Promise.resolve(
          Response.json({
            token: "tok-stub",
            tokenType: "Bearer",
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          }),
        );
      }
      if (url.endsWith("/api/v1/sync/pull")) {
        pullCalls += 1;
        return Promise.resolve(Response.json(pullResponse({ cursor: "0" })));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    };
    const { client } = makeClient(db, { fetchImpl: stub });

    client.notifyEnqueued(MUTATION_TYPES.masterUpdate);
    await flushAsync();
    expect(pullCalls).toBe(0); // debounced

    await vi.advanceTimersByTimeAsync(5_000);
    await flushAsync();
    expect(pullCalls).toBe(1);

    client.notifyEnqueued(FEES_RECORD_PAYMENT);
    await flushAsync();
    expect(pullCalls).toBe(2); // immediate flush, no debounce
  });

  it("allows exactly one concurrent run (second is 'busy')", async () => {
    const db = await seededDb();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stub: typeof fetch = async (input) => {
      const url = urlOf(input);
      if (url.endsWith("/api/v1/auth/token")) {
        return Response.json({
          token: "tok-stub",
          tokenType: "Bearer",
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        });
      }
      if (url.endsWith("/api/v1/sync/pull")) {
        await gate;
        return Response.json(pullResponse({ cursor: "0" }));
      }
      throw new Error(`unexpected ${url}`);
    };
    const { client } = makeClient(db, { fetchImpl: stub });

    const first = client.syncNow();
    await flushAsync(10);
    const second = await client.syncNow();
    expect(second).toEqual({ status: "skipped", reason: "busy" });

    release?.();
    expect((await first).status).toBe("synced");
  });
});

describe("first-run registration", () => {
  it("registers the device, bootstraps the role buckets and anchors the cursor", async () => {
    const db = createTestDb();
    await seedSession(db); // receptionist; no device identity yet

    const deviceId = newId();
    const pullBodies: PullRequest[] = [];
    const bootstrappedTables = new Set<string>();
    server.use(
      http.post(REGISTER_URL, () =>
        HttpResponse.json({
          deviceId,
          deviceCode: "M2ZP",
          scopeVersion: 1,
          epoch: 1,
          minSchemaVersion: 1,
        }),
      ),
      http.post(BOOTSTRAP_URL, async ({ request }) => {
        const body = BootstrapRequestSchema.parse(await request.json());
        expect(body.deviceId).toBe(deviceId);
        bootstrappedTables.add(body.table);
        return HttpResponse.json({
          table: body.table,
          page: body.page,
          rows: [],
          hasMore: false,
          startCursor: "42",
          scopeVersion: 1,
          epoch: 1,
          serverTime: new Date().toISOString(),
        });
      }),
      http.post(PULL_URL, async ({ request }) => {
        const body = PullRequestSchema.parse(await request.json());
        pullBodies.push(body);
        return HttpResponse.json(pullResponse({ cursor: "42" }));
      }),
    );

    const { client } = makeClient(db);
    const result = await client.syncNow();
    expect(result.status).toBe("synced");

    expect(await getSyncState(db, "deviceId")).toBe(deviceId);
    expect(bootstrappedTables).toEqual(
      new Set(clientBucketTables("receptionist")),
    );
    // Fresh cursor anchors on the snapshot start; delta pull resumes there.
    expect(pullBodies[0]?.cursor).toBe("42");
    expect(await getSyncState(db, "pendingResetBuckets")).toEqual([]);
  });
});
