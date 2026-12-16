import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError, type ErrorCode } from "@/lib/errors";
import { compareHlc, decodeHlc } from "@/lib/hlc";
import { newId } from "@/lib/ids";
import {
  MUTATION_TYPES,
  mutationType,
  OutboxMutationSchema,
  UuidV7Schema,
} from "@/lib/sync-protocol";
import { getSyncState, type OfflineDb } from "@/offline/db";
import { registerMutation } from "@/offline/mutation-registry";
import {
  clearBackoff,
  computeBackoffMs,
  deadLetter,
  discardDeadLetter,
  enqueueMutation,
  outboxCounts,
  pruneAcked,
  recoverInflight,
  releaseParked,
  requeueDeadLetterAsNew,
  requeueTransient,
  takePushBatch,
  toWireMutation,
} from "@/offline/outbox";
import {
  createTestDb,
  seedRegisteredDevice,
  seedSession,
  T0,
} from "@/offline/test-kit";

const DAY_MS = 24 * 60 * 60 * 1_000;

// Register the capture-only exemplar once per file (the extension mechanism
// later stages use); fees.recordPayment must enqueue past the grace window.
registerMutation({
  type: mutationType("fees.recordPayment"),
  opSchema: 1,
  argsSchema: z.object({ paymentId: UuidV7Schema }),
  optimisticApply: () => undefined,
});

async function readyDb(now: () => number = () => T0): Promise<OfflineDb> {
  const db = createTestDb();
  await seedRegisteredDevice(db);
  await seedSession(db, {}, now);
  return db;
}

function classCreateInput(id = newId()) {
  return {
    type: MUTATION_TYPES.masterCreate,
    args: { table: "classes", id, data: { name: "Grade 5" } },
    entityIds: [id],
  };
}

async function expectAppError(
  promise: Promise<unknown>,
  code: ErrorCode,
): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (error) => error instanceof AppError && error.code === code,
  );
}

describe("enqueue atomicity", () => {
  it("commits outbox row + optimistic mirror write + HLC advance together", async () => {
    const db = await readyDb();
    const id = newId();
    const result = await enqueueMutation(db, {
      ...classCreateInput(id),
      now: () => T0,
    });

    expect(result).toMatchObject({
      mutationId: 1,
      opSchema: 1,
      status: "pending",
      enqueuedAt: new Date(T0).toISOString(),
    });
    const entry = await db.outbox.get(1);
    expect(entry).toMatchObject({
      type: "master.create",
      status: "pending",
      attempts: 0,
      entityIds: [id],
      hlc: result.hlc,
    });
    // Default optimistic apply came from the registry (05 §5.2/§5.3).
    expect(await db.classes.get(id)).toMatchObject({
      id,
      name: "Grade 5",
      _pending: true,
      _hlc: result.hlc,
    });
    // Persisted clock state advanced to the entry's HLC.
    expect(await getSyncState(db, "hlcState")).toBe(result.hlc);
  });

  it("rolls back the outbox row and HLC state when the optimistic write throws", async () => {
    const db = await readyDb();
    const before = await getSyncState(db, "hlcState");
    await expect(
      enqueueMutation(db, {
        ...classCreateInput(),
        optimistic: () => {
          throw new Error("mirror write failed");
        },
      }),
    ).rejects.toThrow("mirror write failed");

    expect(await db.outbox.count()).toBe(0);
    expect(await db.classes.count()).toBe(0);
    expect(await getSyncState(db, "hlcState")).toBe(before);
  });

  it("supports a caller-provided optimistic callback in the same tx", async () => {
    const db = await readyDb();
    const id = newId();
    await enqueueMutation(db, {
      ...classCreateInput(id),
      optimistic: async (tx) => {
        await tx
          .table("classes")
          .put({ id, name: "Grade 5 (custom)", _pending: true });
      },
    });
    expect(await db.classes.get(id)).toMatchObject({
      name: "Grade 5 (custom)",
    });
  });
});

describe("gap-free monotonic mutationId", () => {
  it("auto-increments without gaps, including across a rolled-back enqueue", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await expect(
      enqueueMutation(db, {
        ...classCreateInput(),
        optimistic: () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    // IndexedDB rolls the key generator back on abort — no burned id.
    const third = await enqueueMutation(db, classCreateInput());
    expect(third.mutationId).toBe(3);
    expect((await db.outbox.toArray()).map((e) => e.mutationId)).toEqual([
      1, 2, 3,
    ]);
  });

  it("never reuses ids after pruning (idempotency key stability)", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await pruneAcked(db, 2);
    expect(await db.outbox.count()).toBe(0);
    const next = await enqueueMutation(db, classCreateInput());
    expect(next.mutationId).toBe(3);
  });
});

describe("HLC monotonicity across enqueues", () => {
  it("strictly increases under a frozen wall clock", async () => {
    const db = await readyDb();
    const hlcs = [];
    for (let i = 0; i < 5; i += 1) {
      const { hlc } = await enqueueMutation(db, {
        ...classCreateInput(),
        now: () => T0,
      });
      hlcs.push(decodeHlc(hlc));
    }
    for (let i = 1; i < hlcs.length; i += 1) {
      expect(compareHlc(hlcs[i - 1]!, hlcs[i]!)).toBe(-1);
    }
    expect(hlcs.every((hlc) => hlc.deviceId === "K7QX")).toBe(true);
  });

  it("strictly increases even when the device clock runs backwards", async () => {
    const db = await readyDb();
    const first = await enqueueMutation(db, {
      ...classCreateInput(),
      now: () => T0,
    });
    const second = await enqueueMutation(db, {
      ...classCreateInput(),
      now: () => T0 - 60_000, // clock jumped back a minute
    });
    expect(compareHlc(decodeHlc(first.hlc), decodeHlc(second.hlc))).toBe(-1);
  });
});

describe("schema-valid-only enqueue", () => {
  it("rejects unregistered mutation types", async () => {
    const db = await readyDb();
    await expectAppError(
      enqueueMutation(db, {
        type: mutationType("papers.generate"),
        args: {},
        entityIds: [newId()],
      }),
      "SYNC_UNKNOWN_MUTATION",
    );
  });

  it("rejects args that fail the registry schema, writing nothing", async () => {
    const db = await readyDb();
    await expectAppError(
      enqueueMutation(db, {
        type: MUTATION_TYPES.masterCreate,
        args: { table: "classes", data: { name: "no id" } },
        entityIds: [newId()],
      }),
      "VAL_INVALID_INPUT",
    );
    await expectAppError(
      enqueueMutation(db, {
        type: MUTATION_TYPES.masterCreate,
        args: { table: "audit_logs", id: newId(), data: {} }, // not whitelisted
        entityIds: [newId()],
      }),
      "VAL_INVALID_INPUT",
    );
    expect(await db.outbox.count()).toBe(0);
  });

  it("rejects empty or malformed entityIds", async () => {
    const db = await readyDb();
    await expectAppError(
      enqueueMutation(db, { ...classCreateInput(), entityIds: [] }),
      "VAL_INVALID_INPUT",
    );
    await expectAppError(
      enqueueMutation(db, {
        ...classCreateInput(),
        entityIds: ["not-a-uuid"],
      }),
      "VAL_INVALID_INPUT",
    );
  });
});

describe("session gating (05 §7)", () => {
  it("refuses to enqueue without a session snapshot", async () => {
    const db = createTestDb();
    await seedRegisteredDevice(db);
    await expectAppError(
      enqueueMutation(db, classCreateInput()),
      "SYNC_NO_OFFLINE_SESSION",
    );
  });

  it("refuses to enqueue on an unregistered device", async () => {
    const db = createTestDb();
    await seedSession(db);
    await expectAppError(
      enqueueMutation(db, classCreateInput()),
      "SYNC_DEVICE_NOT_REGISTERED",
    );
  });

  it("past grace: blocks master edits but still captures payments", async () => {
    const db = await readyDb(() => T0);
    const pastGrace = () => T0 + 15 * DAY_MS;
    await expectAppError(
      enqueueMutation(db, { ...classCreateInput(), now: pastGrace }),
      "SYNC_CAPTURE_ONLY",
    );
    const paymentId = newId();
    const captured = await enqueueMutation(db, {
      type: mutationType("fees.recordPayment"),
      args: { paymentId },
      entityIds: [paymentId],
      now: pastGrace,
    });
    expect(captured.status).toBe("pending");
    expect(await db.outbox.count()).toBe(1);
  });
});

describe("push-batch selection and transitions", () => {
  it("takePushBatch returns FIFO pending entries and marks them inflight", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());

    const batch = await takePushBatch(db, { now: () => T0 });
    expect(batch.map((e) => e.mutationId)).toEqual([1, 2, 3]);
    expect(batch.every((e) => e.status === "inflight")).toBe(true);
    expect(await db.outbox.where("status").equals("pending").count()).toBe(0);
    expect(await takePushBatch(db, { now: () => T0 })).toEqual([]);
  });

  it("honors the limit option", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    const batch = await takePushBatch(db, { limit: 2, now: () => T0 });
    expect(batch.map((e) => e.mutationId)).toEqual([1, 2]);
    expect(await db.outbox.where("status").equals("pending").count()).toBe(1);
  });

  it("transient failure: inflight → pending with attempts+1 and head backoff", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await takePushBatch(db, { now: () => T0 });

    const { requeued, nextAttemptAt } = await requeueTransient(db, {
      error: { code: "INT_UNEXPECTED", message: "503 from push" },
      now: () => T0,
      random: () => 0,
    });
    expect(requeued).toBe(2);
    expect(nextAttemptAt).toBe(
      new Date(T0 + computeBackoffMs(1, () => 0)).toISOString(),
    );

    const head = await db.outbox.get(1);
    expect(head).toMatchObject({
      status: "pending",
      attempts: 1,
      nextAttemptAt,
      error: { code: "INT_UNEXPECTED", message: "503 from push" },
    });
    // Backoff blocks the queue head until it elapses…
    expect(await takePushBatch(db, { now: () => T0 + 1_000 })).toEqual([]);
    // …and any trigger-class event resets it (05 §3.3).
    await clearBackoff(db);
    expect(
      (await takePushBatch(db, { now: () => T0 + 1_000 })).map(
        (e) => e.mutationId,
      ),
    ).toEqual([1, 2]);
  });

  it("computeBackoffMs doubles from 5s and caps at 24h", () => {
    expect(computeBackoffMs(0, () => 0)).toBe(5_000);
    expect(computeBackoffMs(1, () => 0)).toBe(10_000);
    expect(computeBackoffMs(3, () => 0.5)).toBe(40_500);
    expect(computeBackoffMs(64, () => 0)).toBe(24 * 60 * 60 * 1_000);
  });

  it("recoverInflight returns crashed entries to pending unchanged", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await takePushBatch(db, { now: () => T0 });
    expect(await recoverInflight(db)).toBe(1);
    expect(await db.outbox.get(1)).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });

  it("pruneAcked deletes everything at or below the watermark", async () => {
    const db = await readyDb();
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await enqueueMutation(db, classCreateInput());
    await takePushBatch(db, { limit: 2, now: () => T0 });

    expect(await pruneAcked(db, 2)).toBe(2);
    expect((await db.outbox.toArray()).map((e) => e.mutationId)).toEqual([3]);
    expect(await getSyncState(db, "lastServerAck")).toBe(2);
    // A lower ack never regresses the recorded watermark.
    await pruneAcked(db, 1);
    expect(await getSyncState(db, "lastServerAck")).toBe(2);
  });
});

describe("dead letters and poison-chain parking", () => {
  it("deadLetter preserves the full payload and parks dependents by entityIds", async () => {
    const db = await readyDb();
    const student = newId();
    const other = newId();
    const first = await enqueueMutation(db, classCreateInput(student));
    await enqueueMutation(db, classCreateInput(other));
    await enqueueMutation(db, classCreateInput(student));

    const { parked } = await deadLetter(
      db,
      1,
      { code: "PERM_FORBIDDEN", message: "re-authorization failed" },
      () => T0,
    );
    expect(parked).toBe(1);

    const dead = await db.outbox_dead.get(1);
    expect(dead).toMatchObject({
      mutationId: 1,
      status: "dead",
      hlc: first.hlc,
      opSchema: first.opSchema,
      entityIds: [student],
      deadAt: new Date(T0).toISOString(),
      error: { code: "PERM_FORBIDDEN" },
    });
    expect(dead?.args).toEqual({
      table: "classes",
      id: student,
      data: { name: "Grade 5" },
    });

    expect(await db.outbox.get(1)).toBeUndefined();
    expect(await db.outbox.get(2)).toMatchObject({ status: "pending" });
    expect(await db.outbox.get(3)).toMatchObject({ status: "parked" });
    // Parked entries are excluded from push batches.
    const batch = await takePushBatch(db, { now: () => T0 });
    expect(batch.map((e) => e.mutationId)).toEqual([2]);
  });

  it("new enqueues touching a dead entity park immediately", async () => {
    const db = await readyDb();
    const student = newId();
    await enqueueMutation(db, classCreateInput(student));
    await deadLetter(db, 1, { code: "VAL_INVALID_INPUT", message: "bad" });
    const enqueued = await enqueueMutation(db, classCreateInput(student));
    expect(enqueued.status).toBe("parked");
  });

  it("discardDeadLetter releases parked dependents", async () => {
    const db = await readyDb();
    const student = newId();
    await enqueueMutation(db, classCreateInput(student));
    await enqueueMutation(db, classCreateInput(student));
    await deadLetter(db, 1, { code: "VAL_INVALID_INPUT", message: "bad" });
    expect(await db.outbox.get(2)).toMatchObject({ status: "parked" });

    const { released } = await discardDeadLetter(db, 1);
    expect(released).toBe(1);
    expect(await db.outbox.get(2)).toMatchObject({ status: "pending" });
    expect(await db.outbox_dead.count()).toBe(0);
  });

  it("keeps entries parked while ANY overlapping dead letter remains", async () => {
    const db = await readyDb();
    const student = newId();
    await enqueueMutation(db, classCreateInput(student));
    await enqueueMutation(db, classCreateInput(student));
    await enqueueMutation(db, classCreateInput(student));
    await deadLetter(db, 1, { code: "VAL_INVALID_INPUT", message: "a" });
    await deadLetter(db, 2, { code: "VAL_INVALID_INPUT", message: "b" });
    expect(await releaseParked(db)).toBe(0);
    await discardDeadLetter(db, 1);
    expect(await db.outbox.get(3)).toMatchObject({ status: "parked" });
    await discardDeadLetter(db, 2);
    expect(await db.outbox.get(3)).toMatchObject({ status: "pending" });
  });

  it("requeueDeadLetterAsNew re-captures with a fresh id, HLC and opSchema", async () => {
    const db = await readyDb();
    const student = newId();
    const original = await enqueueMutation(db, {
      ...classCreateInput(student),
      now: () => T0,
    });
    await enqueueMutation(db, classCreateInput(student)); // will park
    await deadLetter(db, 1, { code: "VAL_INVALID_INPUT", message: "bad" });

    const requeued = await requeueDeadLetterAsNew(db, 1, {
      now: () => T0 + 1_000,
    });
    expect(requeued.mutationId).toBe(3); // new tail — never a rewrite (G2)
    expect(requeued.hlc).not.toBe(original.hlc);
    expect(await db.outbox_dead.count()).toBe(0);
    expect(await db.outbox.get(2)).toMatchObject({ status: "pending" });
    expect(await db.outbox.get(3)).toMatchObject({
      status: "pending",
      args: { table: "classes", id: student, data: { name: "Grade 5" } },
    });
  });

  it("throws typed errors for unknown entries", async () => {
    const db = await readyDb();
    await expectAppError(
      deadLetter(db, 99, { code: "VAL_INVALID_INPUT", message: "x" }),
      "SYNC_OUTBOX_ENTRY_NOT_FOUND",
    );
    await expectAppError(
      discardDeadLetter(db, 99),
      "SYNC_DEAD_LETTER_NOT_FOUND",
    );
    await expectAppError(
      requeueDeadLetterAsNew(db, 99),
      "SYNC_DEAD_LETTER_NOT_FOUND",
    );
  });
});

describe("wire projection and introspection", () => {
  it("toWireMutation emits a valid protocol envelope", async () => {
    const db = await readyDb();
    const id = newId();
    await enqueueMutation(db, { ...classCreateInput(id), now: () => T0 });
    const entry = await db.outbox.get(1);
    const wire = toWireMutation(entry!);
    expect(OutboxMutationSchema.parse(wire)).toEqual(wire);
    expect(wire).toMatchObject({
      mutationId: 1,
      type: "master.create",
      opSchema: 1,
      entityIds: [id],
      enqueuedAt: new Date(T0).toISOString(),
    });
    // Client-only lifecycle fields never cross the wire.
    expect(wire).not.toHaveProperty("status");
    expect(wire).not.toHaveProperty("attempts");
  });

  it("outboxCounts feeds the global unsynced badge", async () => {
    const db = await readyDb();
    const student = newId();
    await enqueueMutation(db, classCreateInput(student)); // → dead
    await enqueueMutation(db, classCreateInput(student)); // → parked
    await enqueueMutation(db, classCreateInput()); // → inflight
    await enqueueMutation(db, classCreateInput()); // stays pending
    await deadLetter(db, 1, { code: "VAL_INVALID_INPUT", message: "x" });
    await takePushBatch(db, { limit: 1, now: () => T0 });

    expect(await outboxCounts(db)).toEqual({
      pending: 1,
      inflight: 1,
      parked: 1,
      dead: 1,
    });
  });
});
