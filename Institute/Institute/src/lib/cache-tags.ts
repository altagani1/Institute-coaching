import type { Resource } from "@/lib/permissions";

/**
 * Cache-tag registry (07 §0, 03 §4.1 — the BINDING tag grammar):
 *
 * - `{module}:{instituteId}` — a module's collection scope
 * - `{module}:{instituteId}:{qualifier}` — narrower scopes (entity ids,
 *   periods, report keys)
 *
 * The institute id sits in the FIXED second segment of every tenant tag, so
 * cross-tenant invalidation is impossible by construction. Sanctioned extras
 * beyond the ADR-10 module keys: `settings` (institute settings) and
 * `platform:{resource}` (super-admin data, no tenant id — minted directly,
 * not through this helper).
 *
 * Server Actions invalidate with `updateTag(tag)` (read-your-own-writes);
 * the sync push handler and scheduled jobs use `revalidateTag(tag, 'max')`.
 */

export type CacheTagModule = Resource | "settings";

export type CacheTag =
  | `${CacheTagModule}:${string}`
  | `${CacheTagModule}:${string}:${string}`;

export function cacheTagFor(
  module: CacheTagModule,
  instituteId: string,
  qualifier?: string,
): CacheTag {
  if (instituteId === "") {
    throw new RangeError("cacheTagFor requires an instituteId");
  }
  return qualifier === undefined
    ? `${module}:${instituteId}`
    : `${module}:${instituteId}:${qualifier}`;
}
