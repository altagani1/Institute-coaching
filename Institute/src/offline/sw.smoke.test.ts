import path from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * SW smoke test (Stage H spec §5, kept pragmatic): bundle `src/offline/sw.ts`
 * with esbuild EXACTLY like scripts/build-sw.mjs (same defines; manifest left
 * as the `self.__SW_MANIFEST` read so the stub scope can supply it), execute
 * the bundle in a stubbed ServiceWorkerGlobalScope, and assert the lifecycle
 * handlers register and behave without throwing:
 *
 * - install/activate/fetch/message listeners registered (Serwist wiring);
 * - `push` displays a notification from the wire payload;
 * - `notificationclick` focuses/opens the payload's internal URL (and never
 *   an external one);
 * - `SKIP_WAITING` message calls `self.skipWaiting()` (05 §6.1).
 */

type Listener = (event: unknown) => unknown;

interface StubScope {
  listeners: Map<string, Listener[]>;
  shown: Array<{ title: string; options: Record<string, unknown> }>;
  opened: string[];
  skipWaitingCalls: number;
  sandbox: Record<string, unknown>;
  dispatch(type: string, event: Record<string, unknown>): Promise<void>;
}

function makeStubScope(): StubScope {
  const listeners = new Map<string, Listener[]>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const opened: string[] = [];

  const scope: StubScope = {
    listeners,
    shown,
    opened,
    skipWaitingCalls: 0,
    sandbox: {},
    async dispatch(type, event) {
      const pending: unknown[] = [];
      const base = {
        waitUntil: (p: unknown) => pending.push(p),
        ...event,
      };
      for (const listener of listeners.get(type) ?? []) {
        listener(base);
      }
      await Promise.all(pending);
    },
  };

  // `self` IS the sandbox global (classic worker semantics): bare
  // identifiers (location, caches, …) and self.* resolve identically.
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    Request,
    Response,
    Headers,
    TextEncoder,
    TextDecoder,
    fetch: () => Promise.reject(new Error("network disabled in smoke test")),
    location: new URL("https://institute.test/sw.js"),
    navigator: { userAgent: "smoke-test" },
    caches: {
      open: () =>
        Promise.resolve({
          keys: () => Promise.resolve([]),
          match: () => Promise.resolve(undefined),
          put: () => Promise.resolve(),
          delete: () => Promise.resolve(false),
        }),
      keys: () => Promise.resolve([]),
      delete: () => Promise.resolve(false),
      match: () => Promise.resolve(undefined),
    },
    addEventListener: (type: string, listener: Listener) => {
      const existing = listeners.get(type) ?? [];
      existing.push(listener);
      listeners.set(type, existing);
    },
    removeEventListener: () => undefined,
    skipWaiting: () => {
      scope.skipWaitingCalls += 1;
      return Promise.resolve();
    },
    registration: {
      navigationPreload: {
        enable: () => Promise.resolve(),
        disable: () => Promise.resolve(),
      },
      showNotification: (title: string, options: Record<string, unknown>) => {
        shown.push({ title, options });
        return Promise.resolve();
      },
      scope: "https://institute.test/",
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve([]),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve(null);
      },
    },
    // The injectManifest injection point, supplied by the stub scope here.
    __SW_MANIFEST: [
      { url: "/shell", revision: "smoke-build" },
      { url: "/icons/icon-192.png", revision: "abc123" },
    ],
  };
  sandbox["self"] = sandbox;
  sandbox["globalThis"] = sandbox;
  scope.sandbox = sandbox;
  return scope;
}

let bundled: string;

beforeAll(async () => {
  const result = await build({
    entryPoints: [path.resolve(__dirname, "sw.ts")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2020",
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      SW_BUILD: JSON.stringify("smoke-build"),
      LOCAL_SCHEMA_VERSION: "2",
    },
  });
  bundled = result.outputFiles[0]?.text ?? "";
  expect(bundled.length).toBeGreaterThan(0);
});

function bootScope(): StubScope {
  const scope = makeStubScope();
  vm.runInNewContext(bundled, scope.sandbox, { timeout: 10_000 });
  return scope;
}

describe("built sw.js in a stubbed SW global scope", () => {
  it("registers install/activate/fetch/message lifecycle handlers", () => {
    const scope = bootScope();
    for (const type of ["install", "activate", "fetch", "message"]) {
      expect(
        (scope.listeners.get(type) ?? []).length,
        `${type} listener`,
      ).toBeGreaterThan(0);
    }
    // The client half of web push (Stage H).
    expect((scope.listeners.get("push") ?? []).length).toBeGreaterThan(0);
    expect(
      (scope.listeners.get("notificationclick") ?? []).length,
    ).toBeGreaterThan(0);
  });

  it("push displays a notification from the wire payload", async () => {
    const scope = bootScope();
    await scope.dispatch("push", {
      data: {
        json: () => ({
          notificationId: "n1",
          title: "Fee received",
          body: "RCP-2026-000891 · Rs 3,500",
          tag: "fee:n1",
          data: { url: "/fees/students/s1" },
        }),
      },
    });
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.title).toBe("Fee received");
    expect(scope.shown[0]?.options["body"]).toBe("RCP-2026-000891 · Rs 3,500");
    expect(scope.shown[0]?.options["tag"]).toBe("fee:n1");
  });

  it("push tolerates an empty/malformed payload", async () => {
    const scope = bootScope();
    await scope.dispatch("push", {
      data: {
        json: () => {
          throw new Error("not json");
        },
      },
    });
    expect(scope.shown).toHaveLength(1);
    expect(scope.shown[0]?.title).toBe("Institute ERP");
  });

  it("notificationclick opens the payload's internal URL", async () => {
    const scope = bootScope();
    await scope.dispatch("notificationclick", {
      notification: {
        close: () => undefined,
        data: { url: "/fees/students/s1" },
      },
    });
    expect(scope.opened).toEqual(["/fees/students/s1"]);
  });

  it("notificationclick never follows external URLs", async () => {
    const scope = bootScope();
    await scope.dispatch("notificationclick", {
      notification: {
        close: () => undefined,
        data: { url: "https://evil.example/phish" },
      },
    });
    expect(scope.opened).toEqual(["/notifications"]);
  });

  it("SKIP_WAITING message triggers self.skipWaiting (05 §6.1)", async () => {
    const scope = bootScope();
    await scope.dispatch("message", { data: { type: "SKIP_WAITING" } });
    expect(scope.skipWaitingCalls).toBeGreaterThan(0);
  });

  it("unrelated messages never skip waiting (user-prompted activation)", async () => {
    const scope = bootScope();
    await scope.dispatch("message", { data: { type: "PING" } });
    expect(scope.skipWaitingCalls).toBe(0);
  });
});
