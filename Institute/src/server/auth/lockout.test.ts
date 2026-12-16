import { describe, expect, it } from "vitest";

import {
  FAILURE_WINDOW_SECONDS,
  InMemoryLockoutStore,
  isLockedOut,
  registerFailure,
  registerSuccess,
} from "@/server/auth/lockout";

const T0 = new Date("2026-07-26T10:00:00.000Z");

function at(offsetMs: number): Date {
  return new Date(T0.getTime() + offsetMs);
}

/** Store with a controllable clock for TTL-window tests. */
function makeStore(clock: { now: number }) {
  return new InMemoryLockoutStore(() => clock.now);
}

const SUBJECT = { identifier: "Admin@Platform.local ", ip: "203.0.113.7" };

describe("lockout ladder", () => {
  it("4 failures: not locked; 5th failure → 15-minute lock", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);

    for (let i = 0; i < 4; i += 1) {
      const outcome = await registerFailure(store, SUBJECT, T0);
      expect(outcome.lockout).toBe("none");
      expect(outcome.lockoutTriggered).toBe(false);
    }
    expect(await isLockedOut(store, SUBJECT, T0)).toBe(false);

    const fifth = await registerFailure(store, SUBJECT, T0);
    expect(fifth.failures).toBe(5);
    expect(fifth.lockout).toBe("timed");
    expect(fifth.lockoutTriggered).toBe(true);
    expect(fifth.lockedUntil).toEqual(at(15 * 60 * 1000));
    expect(await isLockedOut(store, SUBJECT, T0)).toBe(true);
  });

  it("timed lock expires: unlocked again after 15 minutes", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 5; i += 1) await registerFailure(store, SUBJECT, T0);

    expect(await isLockedOut(store, SUBJECT, at(14 * 60 * 1000))).toBe(true);
    expect(await isLockedOut(store, SUBJECT, at(15 * 60 * 1000))).toBe(false);
  });

  it("does not re-announce lockout on the 6th failure (only exact rung crossings)", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 5; i += 1) await registerFailure(store, SUBJECT, T0);

    const sixth = await registerFailure(store, SUBJECT, T0);
    expect(sixth.lockout).toBe("timed"); // still locked
    expect(sixth.lockoutTriggered).toBe(false); // but not re-logged
  });

  it("10th failure escalates to a 1-hour lock", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 9; i += 1) await registerFailure(store, SUBJECT, T0);

    const tenth = await registerFailure(store, SUBJECT, T0);
    expect(tenth.lockout).toBe("timed");
    expect(tenth.lockoutTriggered).toBe(true);
    expect(tenth.lockedUntil).toEqual(at(60 * 60 * 1000));
    // Locked beyond the 15-minute rung.
    expect(await isLockedOut(store, SUBJECT, at(30 * 60 * 1000))).toBe(true);
    expect(await isLockedOut(store, SUBJECT, at(61 * 60 * 1000))).toBe(false);
  });

  it("20 failures in 24h → locked pending admin unlock (no expiry)", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    let last;
    for (let i = 0; i < 20; i += 1) {
      last = await registerFailure(store, SUBJECT, T0);
    }
    expect(last?.lockout).toBe("admin");
    expect(last?.lockedUntil).toBeNull();
    // Still locked a week later.
    expect(await isLockedOut(store, SUBJECT, at(7 * 24 * 60 * 60 * 1000))).toBe(
      true,
    );
  });

  it("success resets counters and locks", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 5; i += 1) await registerFailure(store, SUBJECT, T0);
    expect(await isLockedOut(store, SUBJECT, T0)).toBe(true);

    await registerSuccess(store, SUBJECT);
    expect(await isLockedOut(store, SUBJECT, T0)).toBe(false);
    // Counting restarts from zero.
    const next = await registerFailure(store, SUBJECT, T0);
    expect(next.failures).toBe(1);
    expect(next.lockout).toBe("none");
  });

  it("failure counters age out with the 24-hour window", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 4; i += 1) await registerFailure(store, SUBJECT, T0);

    // Window elapses — the in-memory TTL expires the counter.
    clock.now = T0.getTime() + (FAILURE_WINDOW_SECONDS + 1) * 1000;
    const afterWindow = await registerFailure(
      store,
      SUBJECT,
      new Date(clock.now),
    );
    expect(afterWindow.failures).toBe(1);
    expect(afterWindow.lockout).toBe("none");
  });
});

describe("per-identifier + per-IP keying", () => {
  it("identifier lock holds across IPs; other identifiers from other IPs stay free", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 5; i += 1) {
      await registerFailure(
        store,
        { identifier: "victim@x.pk", ip: `198.51.100.${i}` },
        T0,
      );
    }
    // Identifier is locked regardless of the attacker's next IP.
    expect(
      await isLockedOut(store, { identifier: "victim@x.pk", ip: "198.51.100.99" }, T0),
    ).toBe(true);
    // Unrelated account from an unseen IP is unaffected.
    expect(
      await isLockedOut(store, { identifier: "other@x.pk", ip: "192.0.2.1" }, T0),
    ).toBe(false);
  });

  it("IP spraying many identifiers locks the IP itself", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    for (let i = 0; i < 5; i += 1) {
      await registerFailure(
        store,
        { identifier: `guess-${i}@x.pk`, ip: "203.0.113.50" },
        T0,
      );
    }
    // Any identifier from the locked IP is now blocked…
    expect(
      await isLockedOut(store, { identifier: "fresh@x.pk", ip: "203.0.113.50" }, T0),
    ).toBe(true);
    // …but the same identifier from elsewhere is not.
    expect(
      await isLockedOut(store, { identifier: "fresh@x.pk", ip: "192.0.2.1" }, T0),
    ).toBe(false);
  });

  it("identifier normalization: case/whitespace variants hit the same counter", async () => {
    const clock = { now: T0.getTime() };
    const store = makeStore(clock);
    await registerFailure(store, { identifier: "User@X.pk" }, T0);
    await registerFailure(store, { identifier: "  user@x.pk " }, T0);
    const third = await registerFailure(store, { identifier: "USER@X.PK" }, T0);
    expect(third.failures).toBe(3);
  });
});
