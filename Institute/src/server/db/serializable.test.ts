import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "@/lib/errors";

import { isSerializationFailure, runSerializable } from "./serializable";

function pg40001(): Error {
  return Object.assign(new Error("could not serialize access"), { code: "40001" });
}

/**
 * `@prisma/adapter-pg` maps SQLSTATE 40001 to a `DriverAdapterError` whose
 * `cause` is `{ kind: "TransactionWriteConflict" }` — the raw code is GONE.
 * Regression pin: caught live when concurrent itest suites aborted a
 * `voidPayment` serializable transaction and the retry loop rethrew.
 */
function driverAdapterConflict(): Error {
  return Object.assign(new Error("TransactionWriteConflict"), {
    name: "DriverAdapterError",
    cause: { kind: "TransactionWriteConflict" },
  });
}

describe("isSerializationFailure", () => {
  it("matches pg 40001, Prisma P2034, nested causes and meta codes", () => {
    expect(isSerializationFailure(pg40001())).toBe(true);
    expect(
      isSerializationFailure(
        new Prisma.PrismaClientKnownRequestError("conflict", {
          code: "P2034",
          clientVersion: "7.9.0",
        }),
      ),
    ).toBe(true);
    expect(
      isSerializationFailure(new Error("wrapped", { cause: pg40001() })),
    ).toBe(true);
    expect(
      isSerializationFailure({ meta: { code: "40001" } }),
    ).toBe(true);
    expect(isSerializationFailure(new Error("boom"))).toBe(false);
    expect(isSerializationFailure(undefined)).toBe(false);
  });

  it("matches Prisma 7 adapter-pg TransactionWriteConflict (raw 40001 dropped)", () => {
    expect(isSerializationFailure(driverAdapterConflict())).toBe(true);
    // …and when the transaction manager nests it one level deeper.
    expect(
      isSerializationFailure(
        new Error("tx aborted", { cause: driverAdapterConflict() }),
      ),
    ).toBe(true);
    // Other adapter kinds are NOT retryable.
    expect(
      isSerializationFailure(
        Object.assign(new Error("TooManyConnections"), {
          name: "DriverAdapterError",
          cause: { kind: "TooManyConnections" },
        }),
      ),
    ).toBe(false);
  });
});

describe("runSerializable (adapter-pg conflict shape)", () => {
  it("retries DriverAdapterError TransactionWriteConflict and succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(driverAdapterConflict())
      .mockResolvedValue("RCP-000002");
    await expect(runSerializable(fn, { retries: 2 })).resolves.toBe(
      "RCP-000002",
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("runSerializable", () => {
  it("returns the first successful attempt", async () => {
    const fn = vi.fn().mockResolvedValue("receipt");
    await expect(runSerializable(fn)).resolves.toBe("receipt");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries serialization failures and succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(pg40001())
      .mockRejectedValueOnce(pg40001())
      .mockResolvedValue("ok");
    await expect(runSerializable(fn, { retries: 3 })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(fn).toHaveBeenLastCalledWith(2); // attempt index passed through
  });

  it("rethrows non-serialization errors immediately", async () => {
    const domainError = new AppError("FEE_RECEIPT_ALREADY_VOIDED", "nope", 409);
    const fn = vi.fn().mockRejectedValue(domainError);
    await expect(runSerializable(fn)).rejects.toBe(domainError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("surfaces INT_SERIALIZATION_RETRY_EXHAUSTED after retries run out", async () => {
    const fn = vi.fn().mockRejectedValue(pg40001());
    const outcome = runSerializable(fn, { retries: 1 });
    await expect(outcome).rejects.toBeInstanceOf(AppError);
    await expect(outcome).rejects.toMatchObject({
      code: "INT_SERIALIZATION_RETRY_EXHAUSTED",
      status: 503,
    });
    expect(fn).toHaveBeenCalledTimes(2); // initial + 1 retry
  });
});
