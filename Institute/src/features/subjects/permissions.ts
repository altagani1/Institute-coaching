import type { Permission } from "@/lib/permissions";

/**
 * Subjects-module permission map (ADR-5 row 5: admin C R U D; teacher R;
 * receptionist R). Assignment writes are `subjects:update` (07 §2.4 —
 * admin-only); subject delete follows the online-only gate of class-structure
 * deletes (07 §2.4 / §1.5).
 */
export const SUBJECTS_PERMISSIONS = {
  read: "subjects:read",
  create: "subjects:create",
  update: "subjects:update",
  assign: "subjects:update",
  delete: "subjects:delete",
} as const satisfies Record<string, Permission>;
