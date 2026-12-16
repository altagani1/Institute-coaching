"use client";

import { useSession } from "next-auth/react";

import { hasPermission, type Permission, type Role } from "@/lib/permissions";
import { useOfflineRole } from "@/offline/use-sync";

/**
 * Client-side permission gate (06 §1 `hooks/use-permission.ts`, ADR-5): the
 * SAME static catalog the server enforces, used here only to hide UI a role
 * cannot use — every Server Action and sync mutation re-authorizes
 * server-side. Works offline by design: the catalog ships in the bundle, and
 * when the network session is unavailable (offline `/shell` boot — the
 * next-auth fetch fails) the role falls back to the Dexie `session_cache`
 * snapshot per 05 §7 ("offline route guards consult the snapshot + the
 * static permission catalog").
 */
export function usePermission(permission: Permission): boolean {
  const { data } = useSession();
  const offlineRole = useOfflineRole();
  const role: Role | undefined = data?.user.role ?? offlineRole;
  return role !== undefined && hasPermission(role, permission);
}
