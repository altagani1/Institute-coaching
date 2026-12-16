import { z } from "zod";

/**
 * Environment validation (ADR-9: Zod at every boundary, fail-fast at boot).
 *
 * - `env` (server) is parsed lazily exactly once on first property access and
 *   is guarded against client-side access. We deliberately do NOT import the
 *   `server-only` package here: it throws outside a React Server environment,
 *   which would break vitest. The `typeof window` guard below gives the same
 *   protection without poisoning the test runner.
 * - `clientEnv` only contains `NEXT_PUBLIC_*` values, referenced literally so
 *   Next.js can inline them into the client bundle.
 */

const serverSchema = z.object({
  // --- Required ---
  DATABASE_URL: z.url(),
  DIRECT_URL: z.url(),
  AUTH_SECRET: z.string().min(1),
  AUTH_URL: z.url(),
  CRON_SECRET: z.string().min(1),

  // --- Optional (features degrade gracefully when unset) ---
  UPSTASH_REDIS_REST_URL: z.url().optional(),
  UPSTASH_REDIS_REST_TOKEN: z.string().min(1).optional(),
  QSTASH_CURRENT_SIGNING_KEY: z.string().min(1).optional(),
  QSTASH_NEXT_SIGNING_KEY: z.string().min(1).optional(),
  /** Publishing token; unset (dev) → deliver-sms runs inline (09 §5.1). */
  QSTASH_TOKEN: z.string().min(1).optional(),
  SUPABASE_URL: z.url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  VAPID_SUBJECT: z.string().min(1).optional(),

  // --- Defaults ---
  SMS_DRIVER: z.enum(["log"]).default("log"),
  /** Minimum client schema version accepted by sync (426 gate; sync spec §8). */
  MIN_CLIENT_SCHEMA: z.coerce.number().int().min(1).default(1),
  /**
   * Minimum client build echoed in every push/pull response (`minClientBuild`,
   * sync spec §8/05 §6.2). `"0"` sorts below every real `SW_BUILD`
   * (`YYYY.MM.DD-n`), i.e. "no build gate" until ops raises it.
   */
  MIN_CLIENT_BUILD: z.string().min(1).default("0"),
});

const clientSchema = z.object({
  NEXT_PUBLIC_APP_URL: z.url(),
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: z.string().min(1).optional(),
});

export type ServerEnv = z.infer<typeof serverSchema>;
export type ClientEnv = z.infer<typeof clientSchema>;

/** Treat empty-string env vars as unset so `.optional()`/`.default()` apply. */
function emptyToUndefined(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    cleaned[key] = value === "" ? undefined : value;
  }
  return cleaned;
}

function parseServerEnv(): ServerEnv {
  if (typeof window !== "undefined") {
    throw new Error(
      "Server environment variables were accessed on the client. " +
        "Import `clientEnv` for NEXT_PUBLIC_* values instead.",
    );
  }
  const result = serverSchema.safeParse(emptyToUndefined(process.env));
  if (!result.success) {
    throw new Error(
      `Invalid server environment variables:\n${z.prettifyError(result.error)}`,
    );
  }
  return result.data;
}

function parseClientEnv(): ClientEnv {
  // NEXT_PUBLIC_* vars must be referenced literally for Next.js build-time
  // inlining — never via dynamic key access on process.env.
  const result = clientSchema.safeParse(
    emptyToUndefined({
      NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
      NEXT_PUBLIC_VAPID_PUBLIC_KEY: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
    }),
  );
  if (!result.success) {
    throw new Error(
      `Invalid client environment variables:\n${z.prettifyError(result.error)}`,
    );
  }
  return result.data;
}

function lazyEnv<T extends object>(parse: () => T): T {
  let cached: T | undefined;
  const resolve = (): T => (cached ??= parse());
  return new Proxy({} as T, {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      return resolve()[prop as keyof T];
    },
    has(_target, prop) {
      return prop in resolve();
    },
    ownKeys() {
      return Reflect.ownKeys(resolve());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const descriptor = Object.getOwnPropertyDescriptor(resolve(), prop);
      return descriptor === undefined
        ? undefined
        : { ...descriptor, configurable: true };
    },
  });
}

/** Server-side environment. Lazily validated once; throws on the client. */
export const env: ServerEnv = lazyEnv(parseServerEnv);

/** Client-safe environment (NEXT_PUBLIC_* only). Lazily validated once. */
export const clientEnv: ClientEnv = lazyEnv(parseClientEnv);
