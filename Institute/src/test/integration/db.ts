import { Pool } from "pg";
import { inject } from "vitest";

/**
 * Worker-side accessors for the testcontainer database started by
 * src/test/integration/setup.ts. URLs travel over vitest provide/inject;
 * pools are built here, inside the worker.
 */

declare module "vitest" {
  export interface ProvidedContext {
    /** Superuser connection (postgres) — BYPASSRLS; fixture setup only. */
    integrationSuperUrl: string;
    /** `app_runtime` connection — non-BYPASSRLS, the intended runtime role. */
    integrationRuntimeUrl: string;
    /**
     * `supa_owner` connection — the NOSUPERUSER/NOBYPASSRLS role that RAN the
     * migrations and OWNS every table (Supabase `postgres` parity). FORCE RLS
     * binds it, so policies evaluate exactly as they do in production.
     */
    integrationOwnerUrl: string;
  }
}

export function superUrl(): string {
  return inject("integrationSuperUrl");
}

export function runtimeUrl(): string {
  return inject("integrationRuntimeUrl");
}

export function ownerUrl(): string {
  return inject("integrationOwnerUrl");
}

/** Superuser pool — RLS does not apply; use for arranging fixtures. */
export function createSuperPool(): Pool {
  return new Pool({ connectionString: superUrl(), max: 4 });
}

/** `app_runtime` pool — what production sees; RLS policies apply. */
export function createRuntimePool(): Pool {
  return new Pool({ connectionString: runtimeUrl(), max: 4 });
}

/** `supa_owner` pool — Supabase-`postgres` parity (table owner, FORCE RLS). */
export function createOwnerPool(): Pool {
  return new Pool({ connectionString: ownerUrl(), max: 4 });
}
