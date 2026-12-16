import type { Permission } from "@/lib/permissions";

/**
 * Classes-module permission map (ADR-5 row 4: admin C R U D; teacher R;
 * receptionist R). Timetable edits and capacity changes ride
 * `classes:update` (07 §1.4); structure deletes — class/section/batch/slot —
 * ride `classes:delete` and are online-only Server Actions (07 §1.5,
 * 03 §10.2).
 */
export const CLASSES_PERMISSIONS = {
  read: "classes:read",
  createStructure: "classes:create",
  updateStructure: "classes:update",
  closeBatch: "classes:update",
  setCurrentSession: "classes:update",
  editTimetable: "classes:update",
  deleteStructure: "classes:delete",
} as const satisfies Record<string, Permission>;
