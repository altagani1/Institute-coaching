import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  clampHlc,
  compareHlc,
  decodeHlc,
  encodeHlc,
  MAX_FUTURE_SKEW_MS,
  nextHlc,
  type Hlc,
} from "@/lib/hlc";

const MAX_PHYSICAL = 9_999_999_999_999;

const deviceIdArb = fc.oneof(
  fc.stringMatching(/^[A-Z2-7]{4}$/), // 4-char base32 device code (sync spec §6)
  fc.uuid(),
  fc.stringMatching(/^[!-~]{1,40}$/),
);

const hlcArb: fc.Arbitrary<Hlc> = fc.record({
  physical: fc.integer({ min: 0, max: MAX_PHYSICAL }),
  logical: fc.integer({ min: 0, max: 0xffff }),
  deviceId: deviceIdArb,
});

describe("encodeHlc / decodeHlc", () => {
  it("encodes zero-padded 13-digit millis and 4-hex-digit counter", () => {
    expect(
      encodeHlc({ physical: 1_753_500_000_000, logical: 10, deviceId: "K7QX" }),
    ).toBe("1753500000000-000a-K7QX");
    expect(encodeHlc({ physical: 0, logical: 0, deviceId: "A" })).toBe(
      "0000000000000-0000-A",
    );
    expect(
      encodeHlc({ physical: 1, logical: 0xffff, deviceId: "dev-1" }),
    ).toBe("0000000000001-ffff-dev-1");
  });

  it("decodes device ids containing dashes (UUIDs)", () => {
    const hlc: Hlc = {
      physical: 1_753_500_000_000,
      logical: 255,
      deviceId: "019f9e16-5c6b-7271-8860-b208990f45c3",
    };
    expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc);
  });

  it("rejects malformed encodings", () => {
    expect(() => decodeHlc("")).toThrow(RangeError);
    expect(() => decodeHlc("123-000a-dev")).toThrow(RangeError); // short millis
    expect(() => decodeHlc("1753500000000-00zz-dev")).toThrow(RangeError);
    expect(() => decodeHlc("1753500000000-000a-")).toThrow(RangeError);
    expect(() => decodeHlc("1753500000000-000A-dev")).toThrow(RangeError); // uppercase hex
  });

  it("rejects invalid Hlc values on encode", () => {
    expect(() => encodeHlc({ physical: -1, logical: 0, deviceId: "A" })).toThrow(RangeError);
    expect(() => encodeHlc({ physical: 1.5, logical: 0, deviceId: "A" })).toThrow(RangeError);
    expect(() =>
      encodeHlc({ physical: MAX_PHYSICAL + 1, logical: 0, deviceId: "A" }),
    ).toThrow(RangeError);
    expect(() => encodeHlc({ physical: 0, logical: 0x1_0000, deviceId: "A" })).toThrow(RangeError);
    expect(() => encodeHlc({ physical: 0, logical: -1, deviceId: "A" })).toThrow(RangeError);
    expect(() => encodeHlc({ physical: 0, logical: 0, deviceId: "" })).toThrow(RangeError);
    expect(() => encodeHlc({ physical: 0, logical: 0, deviceId: "a b" })).toThrow(RangeError);
  });

  it("round-trips every valid HLC (property)", () => {
    fc.assert(
      fc.property(hlcArb, (hlc) => {
        expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc);
      }),
    );
  });

  it("encoded string order equals compareHlc order (property)", () => {
    fc.assert(
      fc.property(hlcArb, hlcArb, (a, b) => {
        const encodedOrder =
          encodeHlc(a) < encodeHlc(b) ? -1 : encodeHlc(a) > encodeHlc(b) ? 1 : 0;
        expect(encodedOrder).toBe(compareHlc(a, b));
      }),
    );
  });
});

describe("compareHlc", () => {
  it("orders by physical, then logical, then deviceId", () => {
    const base: Hlc = { physical: 100, logical: 5, deviceId: "BBBB" };
    expect(compareHlc(base, { ...base, physical: 101 })).toBe(-1);
    expect(compareHlc(base, { ...base, logical: 6 })).toBe(-1);
    expect(compareHlc(base, { ...base, deviceId: "CCCC" })).toBe(-1);
    expect(compareHlc({ ...base, deviceId: "AAAA" }, base)).toBe(-1);
    expect(compareHlc(base, base)).toBe(0);
    expect(compareHlc({ ...base, physical: 101 }, base)).toBe(1);
  });

  it("is a total order: antisymmetric and transitive (property)", () => {
    fc.assert(
      fc.property(hlcArb, hlcArb, (a, b) => {
        expect(compareHlc(a, b)).toBe(-compareHlc(b, a));
        if (compareHlc(a, b) === 0) expect(a).toEqual(b);
      }),
    );
    fc.assert(
      fc.property(hlcArb, hlcArb, hlcArb, (a, b, c) => {
        if (compareHlc(a, b) <= 0 && compareHlc(b, c) <= 0) {
          expect(compareHlc(a, c)).toBeLessThanOrEqual(0);
        }
      }),
    );
  });
});

describe("nextHlc", () => {
  it("takes the wall clock when it moved forward", () => {
    const prev: Hlc = { physical: 1_000, logical: 42, deviceId: "K7QX" };
    expect(nextHlc(prev, 2_000)).toEqual({
      physical: 2_000,
      logical: 0,
      deviceId: "K7QX",
    });
  });

  it("bumps the logical counter when the wall clock stalls or runs backwards", () => {
    const prev: Hlc = { physical: 1_000, logical: 42, deviceId: "K7QX" };
    expect(nextHlc(prev, 1_000)).toEqual({ ...prev, logical: 43 });
    expect(nextHlc(prev, 500)).toEqual({ ...prev, logical: 43 });
  });

  it("rolls counter overflow into the next millisecond", () => {
    const prev: Hlc = { physical: 1_000, logical: 0xffff, deviceId: "K7QX" };
    expect(nextHlc(prev, 900)).toEqual({
      physical: 1_001,
      logical: 0,
      deviceId: "K7QX",
    });
  });

  it("rejects invalid wall clocks", () => {
    const prev: Hlc = { physical: 1_000, logical: 0, deviceId: "K7QX" };
    expect(() => nextHlc(prev, -1)).toThrow(RangeError);
    expect(() => nextHlc(prev, 1.5)).toThrow(RangeError);
    expect(() => nextHlc(prev, MAX_PHYSICAL + 1)).toThrow(RangeError);
  });

  it("is strictly monotonic for any prev and wall clock (property)", () => {
    fc.assert(
      fc.property(
        hlcArb.filter((hlc) => hlc.physical < MAX_PHYSICAL),
        fc.integer({ min: 0, max: MAX_PHYSICAL }),
        (prev, wallClock) => {
          const next = nextHlc(prev, wallClock);
          expect(compareHlc(next, prev)).toBe(1);
          expect(next.deviceId).toBe(prev.deviceId);
        },
      ),
    );
  });

  it("stays monotonic across a chain of events with a jittery clock (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1_000_000 }), {
          minLength: 1,
          maxLength: 200,
        }),
        (clockReadings) => {
          let hlc: Hlc = { physical: 500_000, logical: 0, deviceId: "K7QX" };
          for (const wallClock of clockReadings) {
            const next = nextHlc(hlc, wallClock);
            expect(compareHlc(next, hlc)).toBe(1);
            hlc = next;
          }
        },
      ),
    );
  });
});

describe("clampHlc", () => {
  const serverNow = 1_753_500_000_000;
  const cap = serverNow + MAX_FUTURE_SKEW_MS;

  it("caps future physical at serverNow + 5 min, preserving logical/deviceId", () => {
    const skewed: Hlc = { physical: cap + 60_000, logical: 7, deviceId: "K7QX" };
    expect(clampHlc(skewed, serverNow)).toEqual({
      physical: cap,
      logical: 7,
      deviceId: "K7QX",
    });
  });

  it("passes past-dated and near-future HLCs through untouched (one-sided)", () => {
    const past: Hlc = { physical: serverNow - 86_400_000, logical: 3, deviceId: "K7QX" };
    expect(clampHlc(past, serverNow)).toBe(past); // same object, not a copy
    const nearFuture: Hlc = { physical: cap, logical: 0, deviceId: "K7QX" };
    expect(clampHlc(nearFuture, serverNow)).toBe(nearFuture);
  });

  it("rejects invalid serverNow", () => {
    const hlc: Hlc = { physical: 0, logical: 0, deviceId: "K7QX" };
    expect(() => clampHlc(hlc, -1)).toThrow(RangeError);
    expect(() => clampHlc(hlc, 1.5)).toThrow(RangeError);
  });

  it("is one-sided: never touches non-future HLCs, only lowers future physicals (property)", () => {
    fc.assert(
      fc.property(
        hlcArb,
        fc.integer({ min: 0, max: MAX_PHYSICAL - MAX_FUTURE_SKEW_MS }),
        (hlc, now) => {
          const clamped = clampHlc(hlc, now);
          const limit = now + MAX_FUTURE_SKEW_MS;
          if (hlc.physical <= limit) {
            expect(clamped).toBe(hlc); // untouched
          } else {
            expect(clamped.physical).toBe(limit); // capped, never raised
            expect(clamped.logical).toBe(hlc.logical);
            expect(clamped.deviceId).toBe(hlc.deviceId);
          }
          expect(clamped.physical).toBeLessThanOrEqual(hlc.physical);
          // idempotent
          expect(clampHlc(clamped, now)).toBe(clamped);
        },
      ),
    );
  });
});
