import type { TenantTransaction } from "@/server/db/rls";

/**
 * `sync_scope_versions` bump (sync spec §5): whenever a write changes what a
 * user's devices are allowed to pull (today: `teacher_assignments` — the
 * teacher pull-bucket predicate and RBAC ownership-scope source, 07 §2.3),
 * the affected user's `scope_version` MUST bump in the SAME transaction.
 * The user's next pull then answers with `resetBuckets`, dropping and
 * re-bootstrapping the group data they no longer (or newly) own.
 *
 * Stage C shipped no dedicated helper (registration upserts the row at
 * `scope_version = 1` in device.ts); this module is the shared primitive the
 * assignment write paths call — noted per the module contract.
 */
export async function bumpUserScopeVersion(
  tx: TenantTransaction,
  userId: string,
): Promise<void> {
  await tx.syncScopeVersion.upsert({
    where: { userId },
    // No row yet ⇒ devices registered later start at the created value; 2 is
    // safely ahead of the pre-registration default (1).
    create: { userId, scopeVersion: 2 },
    update: { scopeVersion: { increment: 1 } },
  });
}
