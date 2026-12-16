import { z } from "zod";

/**
 * Last-active sync scope (05 §1.4 shell support). The offline `/shell`
 * document boots with NO network — next-auth's session fetch fails, so the
 * shell cannot learn `(instituteId, userId)` from the server. `SyncProvider`
 * therefore persists the last mounted scope here (localStorage — same
 * per-device durability class as the device-identity fallback in device.ts),
 * and the shell router opens that scope's Dexie database.
 *
 * This record is CHROME METADATA, not an auth grant: offline access is still
 * gated by the Dexie `session_cache` snapshot (05 §7 — grace window,
 * capture-only). Logout clears the snapshot, so a stale last-scope entry
 * only ever yields the "sign in again" explainer.
 */

const LAST_SCOPE_KEY = "ierp:last-scope";

export const LastScopeSchema = z.object({
  instituteId: z.string().min(1),
  userId: z.string().min(1),
  /** Sidebar header label for the offline shell chrome. */
  instituteName: z.string().nullable(),
});
export type LastScope = z.infer<typeof LastScopeSchema>;

export function writeLastScope(scope: LastScope): void {
  try {
    localStorage.setItem(LAST_SCOPE_KEY, JSON.stringify(scope));
  } catch {
    // Privacy mode/quota — non-fatal; the shell shows the sign-in explainer.
  }
}

export function readLastScope(): LastScope | undefined {
  try {
    const raw = localStorage.getItem(LAST_SCOPE_KEY);
    if (raw === null) return undefined;
    const parsed = LastScopeSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function clearLastScope(): void {
  try {
    localStorage.removeItem(LAST_SCOPE_KEY);
  } catch {
    // Ignore.
  }
}
