import {
  KILL_SWITCH_LEVELS,
  type ControlBlock,
  type KillSwitchLevel,
} from "@/lib/sync-protocol";
import { getDb } from "@/server/db/client";

/**
 * Kill-switch control block (05 §6.4): carried on EVERY push/pull response,
 * sourced from `client_flags`. An institute-scoped row overrides the global
 * row (`institute_id IS NULL`); absence of both means `'none'`. No level ever
 * purges the outbox.
 *
 * Access note: `client_flags` carries the standard tenant RLS pair, so the
 * global NULL-institute row is invisible to a tenant GUC context by design.
 * This reader therefore runs one dedicated transaction under the
 * `super_admin` role GUC — scoped to this single SELECT, read-only, and the
 * only sanctioned place outside the platform DAL that does so (the kill
 * switch must be reachable even when tenant plumbing is the broken part).
 */

const LEVELS: ReadonlySet<string> = new Set(KILL_SWITCH_LEVELS);

export async function readControlBlock(
  instituteId: string,
): Promise<ControlBlock> {
  const rows = await getDb().$transaction(async (tx) => {
    // Both GUCs: `platform_access` admits the global NULL row, and a valid
    // `app.institute_id` keeps the OR'd `tenant_isolation` policy's
    // `''::uuid` cast from erroring on pooled connections (see rls.itest).
    await tx.$queryRaw`
      SELECT set_config('app.role', 'super_admin', true),
             set_config('app.institute_id', ${instituteId}, true)`;
    return tx.$queryRaw<{ kill_switch: string; message: string | null }[]>`
      SELECT kill_switch, message
        FROM client_flags
       WHERE institute_id = ${instituteId}::uuid OR institute_id IS NULL
       ORDER BY institute_id NULLS LAST
       LIMIT 1`;
  });
  const row = rows[0];
  if (row === undefined || !LEVELS.has(row.kill_switch)) {
    return { killSwitch: "none" };
  }
  return {
    killSwitch: row.kill_switch as KillSwitchLevel,
    ...(row.message !== null ? { message: row.message } : {}),
  };
}
