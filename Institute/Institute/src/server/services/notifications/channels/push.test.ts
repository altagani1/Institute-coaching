import { WebPushError } from "web-push";
import { afterEach, describe, expect, it } from "vitest";

import {
  deliverPushBatch,
  isWebPushConfigured,
  pushOutcomeFromError,
  webPushConfigFromEnv,
  type WebPushConfig,
} from "@/server/services/notifications/channels/push";

/**
 * Web-push graceful degrade (09 §4.2 + the standing dev reality: VAPID keys
 * optional). The DB-touching skip path (`queued` → `skipped/not_configured`)
 * is asserted in the notifications-engine integration suite; here the pure
 * seams: config detection, error → outcome mapping, and the no-op fast path.
 */

const ENV_KEYS = [
  "NEXT_PUBLIC_VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
] as const;
const saved = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function setEnv(key: (typeof ENV_KEYS)[number], value: string | undefined) {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe("isWebPushConfigured", () => {
  it("requires all three VAPID pieces", () => {
    const full: WebPushConfig = {
      publicKey: "pk",
      privateKey: "sk",
      subject: "mailto:ops@example.com",
    };
    expect(isWebPushConfigured(full)).toBe(true);
    expect(isWebPushConfigured({ ...full, publicKey: undefined })).toBe(false);
    expect(isWebPushConfigured({ ...full, privateKey: undefined })).toBe(false);
    expect(isWebPushConfigured({ ...full, subject: undefined })).toBe(false);
  });

  it("webPushConfigFromEnv treats empty public key as unset", () => {
    setEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "");
    expect(webPushConfigFromEnv().publicKey).toBeUndefined();
    setEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "BPk");
    expect(webPushConfigFromEnv().publicKey).toBe("BPk");
  });
});

describe("pushOutcomeFromError (09 §6 row 5)", () => {
  it("404/410 prune the subscription (gone), never retried", () => {
    expect(
      pushOutcomeFromError(new WebPushError("gone", 410, {}, "", "https://e")),
    ).toEqual({ status: "gone" });
    expect(
      pushOutcomeFromError(new WebPushError("nf", 404, {}, "", "https://e")),
    ).toEqual({ status: "gone" });
  });

  it("5xx is retryable; 4xx (other than gone) is terminal", () => {
    expect(
      pushOutcomeFromError(new WebPushError("boom", 503, {}, "", "https://e")),
    ).toEqual({ status: "failed", errorCode: "NTF_PUSH_503", retryable: true });
    expect(
      pushOutcomeFromError(new WebPushError("bad", 400, {}, "", "https://e")),
    ).toEqual({ status: "failed", errorCode: "NTF_PUSH_400", retryable: false });
  });

  it("non-WebPush errors map to NTF_PROVIDER_UNAVAILABLE (retryable)", () => {
    expect(pushOutcomeFromError(new Error("socket hang up"))).toEqual({
      status: "failed",
      errorCode: "NTF_PROVIDER_UNAVAILABLE",
      retryable: true,
    });
  });
});

describe("deliverPushBatch — degrade fast paths", () => {
  it("empty id list is a pure no-op (no DB, no web-push)", async () => {
    const stats = await deliverPushBatch("01980000-0000-7000-8000-0000000000aa", [], {
      config: { publicKey: undefined, privateKey: undefined, subject: undefined },
    });
    expect(stats).toEqual({
      claimed: 0,
      sent: 0,
      failed: 0,
      requeued: 0,
      skipped: 0,
      subscriptionsExpired: 0,
    });
  });
});
