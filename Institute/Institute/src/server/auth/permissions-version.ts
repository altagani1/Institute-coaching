import { createHash } from "node:crypto";

import { ROLE_PERMISSIONS } from "@/lib/permissions";

/**
 * `pv` claim (04 §1.3): first 16 hex chars of SHA-256 over the canonically
 * serialized role→permission catalog. Records which catalog version
 * authorized an action and lets the offline client detect a stale
 * `session_cache` snapshot. Computed once per process — the catalog is
 * static code.
 */
let cached: string | undefined;

export function permissionsVersion(): string {
  if (cached === undefined) {
    const canonical = JSON.stringify(
      Object.fromEntries(
        Object.entries(ROLE_PERMISSIONS)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([role, permissions]) => [role, [...permissions].sort()]),
      ),
    );
    cached = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  }
  return cached;
}
