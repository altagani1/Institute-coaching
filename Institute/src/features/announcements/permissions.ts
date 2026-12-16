import type { Permission } from "@/lib/permissions";

/**
 * Announcements-module permission map (ADR-5 row 9: admin C R U D A;
 * receptionist C R — draft + read, no approve/delete; teacher R).
 * "A" is the approval gate: leaving draft mode (schedule, publish now,
 * cancel a schedule) is admin-only; receptionist drafts wait for review.
 */
export const ANNOUNCEMENTS_PERMISSIONS = {
  /** Compose a draft + run the audience preview. */
  create: "announcements:create",
  /** List, detail, mirror reader, read receipts. */
  read: "announcements:read",
  /** Edit drafts, expire a published announcement early. */
  update: "announcements:update",
  /** Delete drafts/cancelled rows (published rows are records). */
  delete: "announcements:delete",
  /** Schedule / publish now / cancel — the ADR-5 A gate. */
  approve: "announcements:approve",
} as const satisfies Record<string, Permission>;
