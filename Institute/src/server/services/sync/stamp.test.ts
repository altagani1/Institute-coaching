import { describe, expect, it } from "vitest";

import type { Hlc } from "@/lib/hlc";
import {
  allocateRowVersions,
  stampSyncColumns,
  syncCreateStamp,
  syncUpdateStamp,
  type RowVersionAllocatorTx,
} from "@/server/services/sync/stamp";

const HLC: Hlc = { physical: 1753500000123, logical: 2, deviceId: "K7QX" };
const ENCODED = "1753500000123-0002-K7QX";

/** Fake allocator tx: monotonic counter, records requested increments. */
function fakeTx(start = 0n): RowVersionAllocatorTx & { calls: number[] } {
  let last = start;
  const calls: number[] = [];
  return {
    calls,
    $queryRaw<T>(_query: TemplateStringsArray, ...values: unknown[]): Promise<T> {
      const n = values[0] as number;
      calls.push(n);
      last += BigInt(n);
      return Promise.resolve([{ last_version: last }] as T);
    },
  };
}

describe("allocateRowVersions", () => {
  it("returns the allocated range in ascending order", async () => {
    const tx = fakeTx(997n);
    await expect(allocateRowVersions(tx, "inst", 3)).resolves.toEqual([
      998n,
      999n,
      1000n,
    ]);
    expect(tx.calls).toEqual([3]);
  });

  it("rejects n < 1", async () => {
    await expect(allocateRowVersions(fakeTx(), "inst", 0)).rejects.toThrow(
      RangeError,
    );
  });

  it("throws INT_SYNC_COUNTER_MISSING when the tenant has no counter row", async () => {
    const tx: RowVersionAllocatorTx = {
      $queryRaw: <T>() => Promise.resolve([] as T),
    };
    await expect(allocateRowVersions(tx, "inst", 1)).rejects.toMatchObject({
      code: "INT_SYNC_COUNTER_MISSING",
    });
  });
});

describe("sync column stamps", () => {
  it("create stamp: version 1 + cursor + hlc + actor columns", () => {
    expect(syncCreateStamp({ rowVersion: 42n, hlc: HLC, actor: "u1" })).toEqual({
      version: 1,
      rowVersion: 42n,
      hlc: ENCODED,
      createdBy: "u1",
      updatedBy: "u1",
    });
  });

  it("update stamp: version increment + cursor move + hlc + updatedBy", () => {
    expect(syncUpdateStamp({ rowVersion: 43n, hlc: HLC, actor: "u1" })).toEqual({
      version: { increment: 1 },
      rowVersion: 43n,
      hlc: ENCODED,
      updatedBy: "u1",
    });
  });

  it("stampSyncColumns merges the stamp over domain fields", () => {
    const stamped = stampSyncColumns(
      { name: "Class 6" },
      { rowVersion: 7n, hlc: HLC },
      "create",
    );
    expect(stamped).toEqual({
      name: "Class 6",
      version: 1,
      rowVersion: 7n,
      hlc: ENCODED,
    });
  });
});
