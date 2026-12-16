import { describe, expect, it } from "vitest";
import { isUuid, newId } from "@/lib/ids";

const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("newId", () => {
  it("generates valid version-7 UUIDs", () => {
    const id = newId();
    expect(id).toMatch(UUID_V7_PATTERN);
    expect(isUuid(id)).toBe(true);
  });

  it("never collides across a burst", () => {
    const ids = Array.from({ length: 10_000 }, () => newId());
    expect(new Set(ids).size).toBe(ids.length);
  });

  /**
   * Monotonicity note (ADR-3): UUIDv7 embeds a millisecond timestamp, so ids
   * sort lexicographically by creation time; the `uuid` package additionally
   * keeps same-millisecond ids monotonic in-process via its sequence counter.
   * This keeps B-tree inserts right-leaning with near-serial index locality.
   */
  it("v7 ids sort by generation time (in-process monotonic)", () => {
    const ids = Array.from({ length: 5_000 }, () => newId());
    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("isUuid", () => {
  it("accepts any valid UUID version", () => {
    expect(isUuid("019f9e16-5c6b-7271-8860-b208990f45c3")).toBe(true); // v7
    expect(isUuid("6fa459ea-ee8a-3ca4-894e-db77e160355e")).toBe(true); // v3
    expect(isUuid("00000000-0000-0000-0000-000000000000")).toBe(true); // nil
  });

  it("rejects non-UUIDs", () => {
    expect(isUuid("")).toBe(false);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isUuid("019f9e16-5c6b-7271-8860-b208990f45c")).toBe(false); // short
    expect(isUuid("019f9e165c6b72718860b208990f45c3")).toBe(false); // no dashes
    expect(isUuid("zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz")).toBe(false);
  });
});
