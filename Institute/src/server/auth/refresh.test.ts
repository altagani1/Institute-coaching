import { describe, expect, it } from "vitest";

import {
  ACCESS_TOKEN_TTL_MS,
  generateRefreshSecret,
  hashRefreshSecret,
  isAccessTierFresh,
  REFRESH_GRACE_MS,
  rotateRefreshSession,
  SESSION_ABSOLUTE_LIFETIME_MS,
  type RefreshSessionRow,
  type RefreshTokenStore,
  type RotateUpdate,
} from "@/server/auth/refresh";

/** In-memory store double mirroring the sessions-row semantics. */
class FakeStore implements RefreshTokenStore {
  row: RefreshSessionRow | null;
  events: Array<{ event: string; sessionId: string; userId: string }> = [];
  revocations: Array<{ sessionId: string; reason: string; at: Date }> = [];
  rotateCalls = 0;

  constructor(row: RefreshSessionRow) {
    this.row = row;
  }

  find(sessionId: string): Promise<RefreshSessionRow | null> {
    return Promise.resolve(
      this.row !== null && this.row.id === sessionId ? { ...this.row } : null,
    );
  }

  rotate(sessionId: string, update: RotateUpdate): Promise<void> {
    if (this.row === null || this.row.id !== sessionId) {
      throw new Error("rotate on missing session");
    }
    this.rotateCalls += 1;
    this.row = {
      ...this.row,
      refreshTokenHash: update.refreshTokenHash,
      previousTokenHash: update.previousTokenHash,
      previousValidUntil: update.previousValidUntil,
      rotationCount: this.row.rotationCount + 1,
    };
    return Promise.resolve();
  }

  revoke(sessionId: string, reason: string, at: Date): Promise<void> {
    this.revocations.push({ sessionId, reason, at });
    if (this.row !== null && this.row.id === sessionId) {
      this.row = { ...this.row, revokedAt: at };
    }
    return Promise.resolve();
  }

  recordEvent(entry: {
    event: "refresh_reused";
    userId: string;
    sessionId: string;
  }): Promise<void> {
    this.events.push({
      event: entry.event,
      sessionId: entry.sessionId,
      userId: entry.userId,
    });
    return Promise.resolve();
  }
}

const T0 = new Date("2026-07-26T10:00:00.000Z");

function makeSession(secret: string): RefreshSessionRow {
  return {
    id: "0198f1f0-0000-7000-8000-000000000001",
    userId: "0198f1f0-0000-7000-8000-0000000000aa",
    instituteId: "0198f1f0-0000-7000-8000-0000000000bb",
    refreshTokenHash: hashRefreshSecret(secret),
    previousTokenHash: null,
    previousValidUntil: null,
    rotationCount: 3,
    absoluteExpiresAt: new Date(T0.getTime() + SESSION_ABSOLUTE_LIFETIME_MS),
    revokedAt: null,
  };
}

function freshCache() {
  return new Map<
    string,
    { presentedHash: string; secret: string; expiresAt: number }
  >();
}

describe("rotateRefreshSession — happy path", () => {
  it("rotates in place: new hash, previous kept with 60s grace, count++", async () => {
    const secret = generateRefreshSecret();
    const store = new FakeStore(makeSession(secret));
    const oldHash = store.row!.refreshTokenHash;

    const outcome = await rotateRefreshSession(
      store,
      { sessionId: store.row!.id, presentedSecret: secret, now: T0 },
      freshCache(),
    );

    expect(outcome.status).toBe("rotated");
    if (outcome.status !== "rotated") throw new Error("unreachable");
    expect(outcome.secret).not.toBe(secret);
    expect(store.row!.refreshTokenHash).toBe(hashRefreshSecret(outcome.secret));
    expect(store.row!.previousTokenHash).toBe(oldHash);
    expect(store.row!.previousValidUntil).toEqual(
      new Date(T0.getTime() + REFRESH_GRACE_MS),
    );
    expect(store.row!.rotationCount).toBe(4);
    expect(store.revocations).toHaveLength(0);
    expect(store.events).toHaveLength(0);
  });

  it("returns distinct secrets across consecutive rotations", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));
    const cache = freshCache();

    const first = await rotateRefreshSession(
      store,
      { sessionId: store.row!.id, presentedSecret: s0, now: T0 },
      cache,
    );
    if (first.status !== "rotated") throw new Error("expected rotation");
    const second = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: first.secret,
        now: new Date(T0.getTime() + ACCESS_TOKEN_TTL_MS),
      },
      cache,
    );
    if (second.status !== "rotated") throw new Error("expected rotation");
    expect(second.secret).not.toBe(first.secret);
    expect(store.row!.rotationCount).toBe(5);
  });
});

describe("rotateRefreshSession — grace reuse (network race)", () => {
  it("same process: racing request re-presenting the retired secret gets the SAME replacement", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));
    const cache = freshCache();

    const winner = await rotateRefreshSession(
      store,
      { sessionId: store.row!.id, presentedSecret: s0, now: T0 },
      cache,
    );
    if (winner.status !== "rotated") throw new Error("expected rotation");

    const racer = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: s0,
        now: new Date(T0.getTime() + 5_000),
      },
      cache,
    );
    expect(racer.status).toBe("rotated");
    if (racer.status !== "rotated") throw new Error("unreachable");
    expect(racer.secret).toBe(winner.secret);
    // Idempotent replay — no second in-place rotation.
    expect(store.rotateCalls).toBe(1);
  });

  it("cross-instance (cold cache): rotates again WITHOUT extending the grace deadline", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));

    const first = await rotateRefreshSession(
      store,
      { sessionId: store.row!.id, presentedSecret: s0, now: T0 },
      freshCache(),
    );
    if (first.status !== "rotated") throw new Error("expected rotation");
    const graceDeadline = store.row!.previousValidUntil;

    // Different cache = different process/instance.
    const second = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: s0,
        now: new Date(T0.getTime() + 30_000),
      },
      freshCache(),
    );
    expect(second.status).toBe("rotated");
    if (second.status !== "rotated") throw new Error("unreachable");
    expect(second.secret).not.toBe(first.secret);
    expect(store.row!.previousTokenHash).toBe(hashRefreshSecret(s0));
    expect(store.row!.previousValidUntil).toEqual(graceDeadline); // not extended
    expect(store.row!.rotationCount).toBe(5);
  });
});

describe("rotateRefreshSession — reuse detection", () => {
  it("previous secret OUTSIDE grace → revoke('refresh_reuse') + login_history refresh_reused", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));

    await rotateRefreshSession(
      store,
      { sessionId: store.row!.id, presentedSecret: s0, now: T0 },
      freshCache(),
    );

    const outcome = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: s0,
        now: new Date(T0.getTime() + REFRESH_GRACE_MS + 1_000),
      },
      freshCache(),
    );

    expect(outcome.status).toBe("reused");
    expect(store.revocations).toEqual([
      expect.objectContaining({
        sessionId: store.row!.id,
        reason: "refresh_reuse",
      }),
    ]);
    expect(store.events).toEqual([
      expect.objectContaining({ event: "refresh_reused" }),
    ]);
    expect(store.row!.revokedAt).not.toBeNull();
  });

  it("a secret matching NOTHING → theft: revoke + event", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));

    const outcome = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: generateRefreshSecret(),
        now: T0,
      },
      freshCache(),
    );

    expect(outcome.status).toBe("reused");
    expect(store.revocations[0]?.reason).toBe("refresh_reuse");
    expect(store.events[0]?.event).toBe("refresh_reused");
  });

  it("a revoked session refuses rotation with the CURRENT secret", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));
    await store.revoke(store.row!.id, "logout", T0);

    const outcome = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: s0,
        now: new Date(T0.getTime() + 1_000),
      },
      freshCache(),
    );
    expect(outcome).toEqual({ status: "invalid", reason: "revoked" });
  });
});

describe("rotateRefreshSession — lifetime boundaries", () => {
  it("refuses past absolute_expires_at (re-authentication required)", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));

    const outcome = await rotateRefreshSession(
      store,
      {
        sessionId: store.row!.id,
        presentedSecret: s0,
        now: new Date(T0.getTime() + SESSION_ABSOLUTE_LIFETIME_MS),
      },
      freshCache(),
    );
    expect(outcome).toEqual({ status: "invalid", reason: "expired" });
    expect(store.rotateCalls).toBe(0);
  });

  it("unknown session id → invalid not_found", async () => {
    const s0 = generateRefreshSecret();
    const store = new FakeStore(makeSession(s0));
    const outcome = await rotateRefreshSession(
      store,
      {
        sessionId: "0198f1f0-0000-7000-8000-00000000dead",
        presentedSecret: s0,
        now: T0,
      },
      freshCache(),
    );
    expect(outcome).toEqual({ status: "invalid", reason: "not_found" });
  });
});

describe("access tier freshness", () => {
  it("fresh strictly before accessExpiresAt, stale at/after, stale when missing", () => {
    const at = T0.getTime() + ACCESS_TOKEN_TTL_MS;
    expect(isAccessTierFresh(at, T0)).toBe(true);
    expect(isAccessTierFresh(at, new Date(at))).toBe(false);
    expect(isAccessTierFresh(at, new Date(at + 1))).toBe(false);
    expect(isAccessTierFresh(undefined, T0)).toBe(false);
  });
});
