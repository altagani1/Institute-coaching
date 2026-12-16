import type { DefaultSession } from "next-auth";

import type { Role } from "@/lib/permissions";

/**
 * Auth.js v5 module augmentation for the 04 §1.3 session envelope.
 * The JWT carries the short claim names from the spec (`iid`, `pv`, `sid`);
 * the exposed `Session` uses descriptive names for app code.
 */
declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: Role;
      instituteId: string | null;
      instituteName: string | null;
      sessionId: string;
      mustChangePassword: boolean;
      permissionsVersion: string;
      /**
       * Impersonation attribution (ADR-2): set ONLY during an audited
       * super-admin impersonation session (platform module); the DAL copies
       * it into `TenantContext.onBehalfOf` → `audit_logs.on_behalf_of`.
       */
      onBehalfOf?: string;
      /** `impersonation_sessions.id` for the active impersonation, if any. */
      impersonationId?: string;
      /** Epoch ms expiry of the impersonation window (04 §1.3 `impExp`). */
      impersonationExpiresAt?: number;
    } & DefaultSession["user"];
    /** Epoch ms end of the 15-minute access tier (Stage C session_cache input). */
    accessExpiresAt: number;
    /**
     * UPDATE-CHANNEL ONLY (never present on a read session): the payload the
     * platform impersonation actions pass through `unstable_update()`. The
     * `jwt` callback re-validates it against the `impersonation_sessions`
     * row before minting any claim — the payload itself is untrusted because
     * any signed-in client can POST the session endpoint (see
     * `applyImpersonationUpdate` in `src/server/auth/config.ts`).
     */
    impersonation?: { id: string; instituteId: string } | null;
  }

  /** Shape returned by the Credentials `authorize()` (all optional — OAuth-free). */
  interface User {
    role?: Role;
    instituteId?: string | null;
    instituteName?: string | null;
    sessionId?: string;
    mustChangePassword?: boolean;
    /** Raw rotating refresh secret — lives ONLY inside the encrypted JWE. */
    refreshSecret?: string;
    /** Epoch ms — login + 30 days. */
    absoluteExpiresAt?: number;
    permissionsVersion?: string;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    /** `instituteId` (04 §1.3 `iid`) — null only for super_admin. */
    iid?: string | null;
    role?: Role;
    /** Permissions-catalog hash (04 §1.3 `pv`). */
    pv?: string;
    /** `sessions.id` (04 §1.3 `sid`). */
    sid?: string;
    /** Token audience: `'app'` for the cookie JWE (04 §1.3). */
    aud?: string;
    /** Epoch ms end of the 15-minute access tier. */
    accessExpiresAt?: number;
    /** Epoch ms absolute session lifetime (login + 30 d). */
    absoluteExpiresAt?: number;
    /** Raw rotating refresh secret (hashed in the sessions row). */
    refreshSecret?: string;
    mustChangePassword?: boolean;
    instituteName?: string | null;
    /**
     * Impersonation claims (04 §1.3): `act` = the real super-admin actor
     * (present ⇔ impersonating; maps to `audit_logs.on_behalf_of`), `impExp`
     * = epoch ms expiry (≤ 60 min, non-renewable), `impId` = the audited
     * `impersonation_sessions.id`. While set, `iid`/`role`/`instituteName`
     * carry the TARGET institute's admin view; stripping them restores the
     * super-admin platform view (`role: 'super_admin'`, `iid: null`).
     */
    act?: string;
    impExp?: number;
    impId?: string;
  }
}
