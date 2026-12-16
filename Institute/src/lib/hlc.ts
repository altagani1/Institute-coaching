/**
 * Hybrid logical clock (sync spec §3.1) — the last-write ordering primitive
 * for field-level LWW merges. Ordering never trusts wall clocks alone:
 * `nextHlc` advances past the previous HLC even when the device clock runs
 * backwards, and the server clamps future-skewed physical components at apply
 * time (§6/§9) while preserving past-dated ones (legitimate offline captures).
 */

export interface Hlc {
  /** Unix epoch milliseconds (13 decimal digits when encoded). */
  physical: number;
  /** Tie-break counter within one physical millisecond (0..0xffff). */
  logical: number;
  /** Owning device identifier (device code or UUID). */
  deviceId: string;
}

/** Server-side cap on future physical skew: `serverNow + 5 min` (§6). */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;

const MAX_PHYSICAL = 9_999_999_999_999; // largest 13-digit value (year ~2286)
const MAX_LOGICAL = 0xffff;
// Printable, non-whitespace ASCII — keeps encoded HLCs safely sortable and
// unambiguous in text columns.
const DEVICE_ID_PATTERN = /^[!-~]+$/;
const ENCODED_PATTERN = /^(\d{13})-([0-9a-f]{4})-([!-~]+)$/;

function assertValidHlc(hlc: Hlc): void {
  if (
    !Number.isSafeInteger(hlc.physical) ||
    hlc.physical < 0 ||
    hlc.physical > MAX_PHYSICAL
  ) {
    throw new RangeError(
      `Hlc.physical must be an integer in [0, ${MAX_PHYSICAL}], got ${hlc.physical}`,
    );
  }
  if (
    !Number.isSafeInteger(hlc.logical) ||
    hlc.logical < 0 ||
    hlc.logical > MAX_LOGICAL
  ) {
    throw new RangeError(
      `Hlc.logical must be an integer in [0, ${MAX_LOGICAL}], got ${hlc.logical}`,
    );
  }
  if (!DEVICE_ID_PATTERN.test(hlc.deviceId)) {
    throw new RangeError(
      `Hlc.deviceId must be non-empty printable ASCII, got ${JSON.stringify(hlc.deviceId)}`,
    );
  }
}

/**
 * Encode as the sortable string `PPPPPPPPPPPPP-LLLL-deviceId`
 * (13-digit zero-padded millis, 4-hex-digit zero-padded counter).
 * Lexicographic order of encoded HLCs equals `compareHlc` order.
 */
export function encodeHlc(hlc: Hlc): string {
  assertValidHlc(hlc);
  const physical = String(hlc.physical).padStart(13, "0");
  const logical = hlc.logical.toString(16).padStart(4, "0");
  return `${physical}-${logical}-${hlc.deviceId}`;
}

/** Inverse of {@link encodeHlc}. Throws on malformed input. */
export function decodeHlc(encoded: string): Hlc {
  const match = ENCODED_PATTERN.exec(encoded);
  if (match === null) {
    throw new RangeError(`Malformed HLC string: ${JSON.stringify(encoded)}`);
  }
  return {
    physical: Number(match[1]),
    logical: parseInt(match[2] as string, 16),
    deviceId: match[3] as string,
  };
}

/**
 * Total order: physical, then logical, then deviceId (final tie-break makes
 * concurrent writes from distinct devices deterministically ordered).
 * Returns -1 | 0 | 1.
 */
export function compareHlc(a: Hlc, b: Hlc): number {
  if (a.physical !== b.physical) return a.physical < b.physical ? -1 : 1;
  if (a.logical !== b.logical) return a.logical < b.logical ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return 0;
}

/**
 * Advance the clock for a local event: take the wall clock when it moved
 * forward, otherwise bump the logical counter — the result is strictly
 * greater than `prev` even under a backwards-running device clock.
 * Counter overflow (> 0xffff) rolls into the next millisecond.
 */
export function nextHlc(prev: Hlc, wallClock: number): Hlc {
  assertValidHlc(prev);
  if (
    !Number.isSafeInteger(wallClock) ||
    wallClock < 0 ||
    wallClock > MAX_PHYSICAL
  ) {
    throw new RangeError(
      `wallClock must be an integer in [0, ${MAX_PHYSICAL}], got ${wallClock}`,
    );
  }
  if (wallClock > prev.physical) {
    return { physical: wallClock, logical: 0, deviceId: prev.deviceId };
  }
  if (prev.logical >= MAX_LOGICAL) {
    return { physical: prev.physical + 1, logical: 0, deviceId: prev.deviceId };
  }
  return {
    physical: prev.physical,
    logical: prev.logical + 1,
    deviceId: prev.deviceId,
  };
}

/**
 * One-sided server clamp (§6/§9): cap a FUTURE physical component at
 * `serverNow + 5 min` so a skewed device clock cannot dominate LWW; past-dated
 * HLCs are legitimate offline captures and pass through untouched. (The
 * > 24 h `SYNC_CLOCK_SKEW` rejection is enforced server-side, not here.)
 */
export function clampHlc(hlc: Hlc, serverNow: number): Hlc {
  assertValidHlc(hlc);
  if (!Number.isSafeInteger(serverNow) || serverNow < 0) {
    throw new RangeError(
      `serverNow must be a non-negative integer, got ${serverNow}`,
    );
  }
  const cap = Math.min(serverNow + MAX_FUTURE_SKEW_MS, MAX_PHYSICAL);
  if (hlc.physical <= cap) return hlc;
  return { physical: cap, logical: hlc.logical, deviceId: hlc.deviceId };
}
