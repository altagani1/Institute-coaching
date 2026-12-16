import { afterEach, describe, expect, it, vi } from "vitest";

const VALID_SERVER_ENV: Record<string, string> = {
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5433/institute_erp",
  DIRECT_URL: "postgresql://postgres:postgres@localhost:5433/institute_erp",
  AUTH_SECRET: "test-auth-secret",
  AUTH_URL: "http://localhost:3000",
  CRON_SECRET: "test-cron-secret",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
};

const ALL_KEYS = [
  ...Object.keys(VALID_SERVER_ENV),
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "QSTASH_CURRENT_SIGNING_KEY",
  "QSTASH_NEXT_SIGNING_KEY",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "ANTHROPIC_API_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "SMS_DRIVER",
  "MIN_CLIENT_SCHEMA",
  "NEXT_PUBLIC_VAPID_PUBLIC_KEY",
];

/** Reset the module registry and load env.ts against a controlled process.env. */
async function loadEnv(vars: Record<string, string | undefined>) {
  vi.resetModules();
  for (const key of ALL_KEYS) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);
  return await import("@/lib/env");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("env (server)", () => {
  it("parses a valid environment", async () => {
    const { env } = await loadEnv(VALID_SERVER_ENV);
    expect(env.DATABASE_URL).toBe(VALID_SERVER_ENV.DATABASE_URL);
    expect(env.AUTH_SECRET).toBe("test-auth-secret");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("applies defaults: SMS_DRIVER='log', MIN_CLIENT_SCHEMA=1", async () => {
    const { env } = await loadEnv(VALID_SERVER_ENV);
    expect(env.SMS_DRIVER).toBe("log");
    expect(env.MIN_CLIENT_SCHEMA).toBe(1);
  });

  it("coerces MIN_CLIENT_SCHEMA to an integer", async () => {
    const { env } = await loadEnv({ ...VALID_SERVER_ENV, MIN_CLIENT_SCHEMA: "7" });
    expect(env.MIN_CLIENT_SCHEMA).toBe(7);
  });

  it("rejects a non-integer MIN_CLIENT_SCHEMA", async () => {
    const { env } = await loadEnv({
      ...VALID_SERVER_ENV,
      MIN_CLIENT_SCHEMA: "1.5",
    });
    expect(() => env.MIN_CLIENT_SCHEMA).toThrow(/MIN_CLIENT_SCHEMA/);
  });

  it("treats empty strings as unset (optional/default still apply)", async () => {
    const { env } = await loadEnv({
      ...VALID_SERVER_ENV,
      UPSTASH_REDIS_REST_URL: "",
      MIN_CLIENT_SCHEMA: "",
    });
    expect(env.UPSTASH_REDIS_REST_URL).toBeUndefined();
    expect(env.MIN_CLIENT_SCHEMA).toBe(1);
  });

  it("fails fast with a readable aggregate message listing every problem", async () => {
    const { env } = await loadEnv({
      NEXT_PUBLIC_APP_URL: "http://localhost:3000",
      AUTH_URL: "not a url",
    });
    let message = "";
    try {
      void env.DATABASE_URL;
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Invalid server environment variables");
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("AUTH_SECRET");
    expect(message).toContain("AUTH_URL");
    expect(message).toContain("CRON_SECRET");
  });

  it("parses lazily, exactly once (later process.env changes are ignored)", async () => {
    const { env } = await loadEnv(VALID_SERVER_ENV);
    expect(env.CRON_SECRET).toBe("test-cron-secret");
    vi.stubEnv("CRON_SECRET", "changed-later");
    expect(env.CRON_SECRET).toBe("test-cron-secret");
  });

  it("supports `in` checks and spreading via the proxy", async () => {
    const { env } = await loadEnv(VALID_SERVER_ENV);
    expect("DATABASE_URL" in env).toBe(true);
    expect({ ...env }.SMS_DRIVER).toBe("log");
  });

  it("throws when server env is accessed with a window global present", async () => {
    const { env } = await loadEnv(VALID_SERVER_ENV);
    vi.stubGlobal("window", {});
    expect(() => env.DATABASE_URL).toThrow(/accessed on the client/);
  });
});

describe("clientEnv", () => {
  it("parses NEXT_PUBLIC_* values", async () => {
    const { clientEnv } = await loadEnv({
      ...VALID_SERVER_ENV,
      NEXT_PUBLIC_VAPID_PUBLIC_KEY: "vapid-public-key",
    });
    expect(clientEnv.NEXT_PUBLIC_APP_URL).toBe("http://localhost:3000");
    expect(clientEnv.NEXT_PUBLIC_VAPID_PUBLIC_KEY).toBe("vapid-public-key");
  });

  it("leaves the optional VAPID public key undefined when unset", async () => {
    const { clientEnv } = await loadEnv(VALID_SERVER_ENV);
    expect(clientEnv.NEXT_PUBLIC_VAPID_PUBLIC_KEY).toBeUndefined();
  });

  it("fails fast when NEXT_PUBLIC_APP_URL is missing", async () => {
    const { clientEnv } = await loadEnv({
      ...VALID_SERVER_ENV,
      NEXT_PUBLIC_APP_URL: undefined,
    });
    expect(() => clientEnv.NEXT_PUBLIC_APP_URL).toThrow(
      /Invalid client environment variables[\s\S]*NEXT_PUBLIC_APP_URL/,
    );
  });

  it("does not require server-only variables", async () => {
    const { clientEnv } = await loadEnv({
      NEXT_PUBLIC_APP_URL: "https://app.example.com",
    });
    expect(clientEnv.NEXT_PUBLIC_APP_URL).toBe("https://app.example.com");
  });
});
