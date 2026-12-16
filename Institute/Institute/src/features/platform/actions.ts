"use server";

import { headers } from "next/headers";

import { AppError, notFoundError, toEnvelope } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { fail, ok, type ActionResult } from "@/lib/result";
import { unstable_update } from "@/server/auth";
import { requireSession } from "@/server/auth/session";
import {
  withPlatformTransaction,
  type PlatformTransaction,
} from "@/server/db/rls";
import { writeAudit } from "@/server/services/audit";
import { hashPassword, provisionInstitute } from "@/server/services/platform";

import { requirePlatformAccess } from "./queries";
import {
  createInstituteSchema,
  deactivateInstituteUserSchema,
  provisionInstituteUserSchema,
  resetInstituteUserPasswordSchema,
  setInstituteUserRoleSchema,
  setInstituteStatusSchema,
  startImpersonationSchema,
  type CreateInstituteInput,
  type ProvisionInstituteUserInput,
  type ResetInstituteUserPasswordInput,
  type SetInstituteUserRoleInput,
  type DeactivateInstituteUserInput,
  type SetInstituteStatusInput,
  type StartImpersonationInput,
} from "./schemas";
import { generateTempPassword } from "./temp-password";

/**
 * Platform-console Server Actions (ADR-2 super-admin model, 03 §10). All of
 * them: gate on the ADR-5 platform permissions via `requirePlatformAccess`,
 * run inside `withPlatformTransaction` (`SET LOCAL app.role =
 * 'super_admin'`), write an ADR-6 audit row in the SAME transaction, and
 * return `ActionResult` — never throwing across the wire (ADR-9).
 *
 * Impersonation claims are re-minted through Auth.js `unstable_update()`
 * (the only cookie-persisting session mutation next-auth 5 beta.32 supports
 * from a Server Action — see `applyImpersonationUpdate` in
 * `src/server/auth/config.ts` for the trust model).
 */

/** Impersonation window (04 §1.3 `impExp` ≤ 60 min, non-renewable). */
const IMPERSONATION_TTL_MS = 60 * 60 * 1000;

async function requestId(): Promise<string> {
  const h = await headers();
  return h.get("x-request-id") ?? newId();
}

async function lockInstituteForUserManagement(
  tx: PlatformTransaction,
  instituteId: string,
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM institutes
    WHERE id = ${instituteId} AND deleted_at IS NULL
    FOR UPDATE
  `;
  if (rows.length === 0) {
    throw notFoundError("TENANT_NOT_FOUND", "Institute not found.");
  }
}

// ---------------------------------------------------------------------------
// Create institute (wizard → 02 §17.2 provisioning service)
// ---------------------------------------------------------------------------

export interface ProvisionedCredentials {
  instituteId: string;
  adminUserId: string;
  adminEmail: string;
  /** Shown ONCE — only the argon2id hash is stored. */
  tempPassword: string;
}

export async function createInstituteAction(
  input: CreateInstituteInput,
): Promise<ActionResult<ProvisionedCredentials>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess("institutes:create");
    const data = createInstituteSchema.parse(input);
    const tempPassword = generateTempPassword();

    const result = await withPlatformTransaction(ctx, async (tx) => {
      const slugTaken = await tx.institute.findFirst({
        where: { slug: data.slug, deletedAt: null },
        select: { id: true },
      });
      if (slugTaken !== null) {
        throw new AppError(
          "VAL_SLUG_TAKEN",
          "An institute with this slug already exists.",
          409,
        );
      }
      const emailTaken = await tx.user.findFirst({
        where: { email: data.adminEmail, deletedAt: null },
        select: { id: true },
      });
      if (emailTaken !== null) {
        throw new AppError(
          "VAL_EMAIL_TAKEN",
          "A user with this email already exists.",
          409,
        );
      }
      // One code path with the seed (02 §17.2); writes the
      // `platform.institute.provisioned` audit row itself, attributed to us.
      return provisionInstitute(
        tx,
        {
          name: data.name,
          slug: data.slug,
          timezone: data.timezone,
          adminEmail: data.adminEmail,
          adminFullName: data.adminFullName,
          adminPassword: tempPassword,
          adminMustChangePassword: true,
        },
        { userId: session.user.id, role: "super_admin", requestId: rid },
      );
    });

    return ok({
      instituteId: result.instituteId,
      adminUserId: result.adminUserId,
      adminEmail: data.adminEmail,
      tempPassword,
    });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

// ---------------------------------------------------------------------------
// Institute users: add / change predefined role / reset / deactivate
// ---------------------------------------------------------------------------

export async function provisionInstituteUserAction(
  input: ProvisionInstituteUserInput,
): Promise<ActionResult<ProvisionedCredentials>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess(
      "institute-users:create",
    );
    const data = provisionInstituteUserSchema.parse(input);
    const tempPassword = generateTempPassword();
    const passwordHash = await hashPassword(tempPassword);
    const now = new Date();

    const adminUserId = await withPlatformTransaction(ctx, async (tx) => {
      const institute = await tx.institute.findFirst({
        where: { id: data.instituteId, deletedAt: null },
        select: { id: true },
      });
      if (institute === null) {
        throw notFoundError("TENANT_NOT_FOUND", "Institute not found.");
      }
      const emailTaken = await tx.user.findFirst({
        where: { email: data.email, deletedAt: null },
        select: { id: true },
      });
      if (emailTaken !== null) {
        throw new AppError(
          "VAL_EMAIL_TAKEN",
          "A user with this email already exists.",
          409,
        );
      }
      const userId = newId();
      await tx.user.create({
        data: {
          id: userId,
          instituteId: data.instituteId,
          role: data.role,
          email: data.email,
          passwordHash,
          mustChangePassword: true,
          fullName: data.fullName,
          status: "active",
          createdAt: now,
          updatedAt: now,
          createdBy: session.user.id,
          version: 1,
        },
      });
      await writeAudit(
        tx,
        {
          instituteId: data.instituteId,
          userId: session.user.id,
          role: "super_admin",
          requestId: rid,
        },
        {
          action: "platform.institute_user.provisioned",
          entityType: "user",
          entityId: userId,
          after: {
            email: data.email,
            fullName: data.fullName,
            role: data.role,
          },
          occurredAt: now,
        },
      );
      return userId;
    });

    return ok({
      instituteId: data.instituteId,
      adminUserId,
      adminEmail: data.email,
      tempPassword,
    });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

export async function resetInstituteUserPasswordAction(
  input: ResetInstituteUserPasswordInput,
): Promise<ActionResult<ProvisionedCredentials>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess(
      "institute-users:update",
    );
    const data = resetInstituteUserPasswordSchema.parse(input);
    const tempPassword = generateTempPassword();
    const passwordHash = await hashPassword(tempPassword);
    const now = new Date();

    const email = await withPlatformTransaction(ctx, async (tx) => {
      const user = await tx.user.findFirst({
        where: {
          id: data.userId,
          instituteId: data.instituteId,
          role: { in: ["admin", "teacher", "receptionist"] },
          deletedAt: null,
        },
        select: { id: true, email: true },
      });
      if (user === null) {
        throw notFoundError(
          "TENANT_USER_NOT_FOUND",
          "Institute user not found.",
        );
      }
      await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          mustChangePassword: true,
          updatedBy: session.user.id,
        },
      });
      // Revoke every session of the reset user (04 §1.5 revocation trigger).
      // TODO(stage-C): also deny the sids in the Redis denylist once the DAL
      // denylist pipeline lands; until then revocation binds at next rotation
      // (≤ 15 min, the documented bound).
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now, revokeReason: "password_reset" },
      });
      await writeAudit(
        tx,
        {
          instituteId: data.instituteId,
          userId: session.user.id,
          role: "super_admin",
          requestId: rid,
        },
        {
          action: "platform.institute_user.password_reset",
          entityType: "user",
          entityId: user.id,
          occurredAt: now,
        },
      );
      return user.email;
    });

    return ok({
      instituteId: data.instituteId,
      adminUserId: data.userId,
      adminEmail: email,
      tempPassword,
    });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

export async function setInstituteUserRoleAction(
  input: SetInstituteUserRoleInput,
): Promise<ActionResult<{ role: SetInstituteUserRoleInput["role"] }>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess(
      "institute-users:update",
    );
    const data = setInstituteUserRoleSchema.parse(input);
    const now = new Date();

    await withPlatformTransaction(ctx, async (tx) => {
      await lockInstituteForUserManagement(tx, data.instituteId);
      const user = await tx.user.findFirst({
        where: {
          id: data.userId,
          instituteId: data.instituteId,
          role: { in: ["admin", "teacher", "receptionist"] },
          deletedAt: null,
        },
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
          status: true,
        },
      });
      if (user === null) {
        throw notFoundError(
          "TENANT_USER_NOT_FOUND",
          "Institute user not found.",
        );
      }
      if (user.role === data.role) return;

      if (
        user.role === "admin" &&
        user.status === "active" &&
        data.role !== "admin"
      ) {
        const remainingAdmins = await tx.user.count({
          where: {
            instituteId: data.instituteId,
            role: "admin",
            status: "active",
            deletedAt: null,
            id: { not: user.id },
          },
        });
        if (remainingAdmins === 0) {
          throw new AppError(
            "TENANT_LAST_ACTIVE_ADMIN",
            "An institute must keep at least one active admin.",
            409,
          );
        }
      }

      await tx.user.update({
        where: { id: user.id },
        data: {
          role: data.role,
          updatedBy: session.user.id,
          version: { increment: 1 },
        },
      });
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now, revokeReason: "role_changed" },
      });
      await writeAudit(
        tx,
        {
          instituteId: data.instituteId,
          userId: session.user.id,
          role: "super_admin",
          requestId: rid,
        },
        {
          action: "platform.institute_user.role_changed",
          entityType: "user",
          entityId: user.id,
          before: {
            email: user.email,
            fullName: user.fullName,
            role: user.role,
          },
          after: {
            email: user.email,
            fullName: user.fullName,
            role: data.role,
          },
          occurredAt: now,
        },
      );
    });

    return ok({ role: data.role });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

export async function deactivateInstituteUserAction(
  input: DeactivateInstituteUserInput,
): Promise<ActionResult<{ deactivated: true }>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess(
      "institute-users:delete",
    );
    const data = deactivateInstituteUserSchema.parse(input);
    const now = new Date();

    await withPlatformTransaction(ctx, async (tx) => {
      await lockInstituteForUserManagement(tx, data.instituteId);
      const user = await tx.user.findFirst({
        where: {
          id: data.userId,
          instituteId: data.instituteId,
          role: { in: ["admin", "teacher", "receptionist"] },
          deletedAt: null,
        },
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
          status: true,
        },
      });
      if (user === null) {
        throw notFoundError(
          "TENANT_USER_NOT_FOUND",
          "Institute user not found.",
        );
      }

      if (user.role === "admin" && user.status === "active") {
        const remainingAdmins = await tx.user.count({
          where: {
            instituteId: data.instituteId,
            role: "admin",
            status: "active",
            deletedAt: null,
            id: { not: user.id },
          },
        });
        if (remainingAdmins === 0) {
          throw new AppError(
            "TENANT_LAST_ACTIVE_ADMIN",
            "An institute must keep at least one active admin.",
            409,
          );
        }
      }

      await tx.user.update({
        where: { id: user.id },
        data: {
          deletedAt: now,
          updatedBy: session.user.id,
          version: { increment: 1 },
        },
      });
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now, revokeReason: "account_deactivated" },
      });
      await writeAudit(
        tx,
        {
          instituteId: data.instituteId,
          userId: session.user.id,
          role: "super_admin",
          requestId: rid,
        },
        {
          action: "platform.institute_user.deactivated",
          entityType: "user",
          entityId: user.id,
          before: {
            email: user.email,
            fullName: user.fullName,
            role: user.role,
          },
          occurredAt: now,
        },
      );
    });

    return ok({ deactivated: true });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

// ---------------------------------------------------------------------------
// Deactivate / reactivate institute
// ---------------------------------------------------------------------------

export async function setInstituteStatusAction(
  input: SetInstituteStatusInput,
): Promise<ActionResult<{ status: "active" | "suspended" }>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess("institutes:delete");
    const data = setInstituteStatusSchema.parse(input);
    const now = new Date();

    await withPlatformTransaction(ctx, async (tx) => {
      const institute = await tx.institute.findFirst({
        where: { id: data.instituteId, deletedAt: null },
        select: { id: true, status: true },
      });
      if (institute === null) {
        throw notFoundError("TENANT_NOT_FOUND", "Institute not found.");
      }
      if (institute.status === data.status) return; // idempotent
      await tx.institute.update({
        where: { id: data.instituteId },
        data: {
          status: data.status,
          updatedBy: session.user.id,
          version: { increment: 1 },
        },
      });
      await writeAudit(
        tx,
        {
          instituteId: data.instituteId,
          userId: session.user.id,
          role: "super_admin",
          requestId: rid,
        },
        {
          action:
            data.status === "suspended"
              ? "platform.institute.deactivated"
              : "platform.institute.reactivated",
          entityType: "institute",
          entityId: data.instituteId,
          before: { status: institute.status },
          after: { status: data.status },
          occurredAt: now,
        },
      );
    });

    return ok({ status: data.status });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

// ---------------------------------------------------------------------------
// Audited impersonation (ADR-2, 04 §1.6)
// ---------------------------------------------------------------------------

export async function startImpersonationAction(
  input: StartImpersonationInput,
): Promise<ActionResult<{ redirectTo: string }>> {
  const rid = await requestId();
  try {
    const { session, ctx } = await requirePlatformAccess("institutes:approve");
    const data = startImpersonationSchema.parse(input);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + IMPERSONATION_TTL_MS);
    const impersonationId = newId();

    await withPlatformTransaction(ctx, async (tx) => {
      const institute = await tx.institute.findFirst({
        where: { id: data.instituteId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (institute === null) {
        throw notFoundError("TENANT_NOT_FOUND", "Institute not found.");
      }
      await tx.impersonationSession.create({
        data: {
          id: impersonationId,
          superAdminId: session.user.id,
          instituteId: data.instituteId,
          reason: data.reason,
          startedAt: now,
          expiresAt,
        },
      });
      await writeAudit(
        tx,
        {
          instituteId: data.instituteId,
          userId: session.user.id,
          role: "super_admin",
          requestId: rid,
          onBehalfOf: session.user.id,
        },
        {
          action: "platform.impersonation.started",
          entityType: "impersonation_session",
          entityId: impersonationId,
          after: { reason: data.reason, expiresAt: expiresAt.toISOString() },
          occurredAt: now,
        },
      );
      await tx.loginHistory.create({
        data: {
          id: newId(),
          instituteId: data.instituteId,
          userId: session.user.id,
          identifier: session.user.email ?? "",
          event: "impersonation_start",
          sessionId: session.user.sessionId,
          occurredAt: now,
        },
      });
    });

    // Re-mint the JWE with the target-admin view (04 §1.3 `act`/`impExp`).
    // The jwt callback re-validates against the row we just committed.
    await unstable_update({
      impersonation: { id: impersonationId, instituteId: data.instituteId },
    });

    return ok({ redirectTo: "/dashboard" });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}

export async function stopImpersonationAction(): Promise<
  ActionResult<{ redirectTo: string }>
> {
  const rid = await requestId();
  try {
    const session = await requireSession();
    const { onBehalfOf, impersonationId, instituteId } = session.user;
    if (
      onBehalfOf === undefined ||
      impersonationId === undefined ||
      instituteId === null
    ) {
      throw new AppError(
        "AUTH_NOT_IMPERSONATING",
        "There is no active impersonation session to stop.",
        409,
      );
    }
    const now = new Date();

    // `app.role = 'super_admin'` is justified by the JWE's `act` claim: only
    // the audited start action (a genuine super-admin session) can mint it.
    await withPlatformTransaction(
      { userId: onBehalfOf, requestId: rid },
      async (tx) => {
        await tx.impersonationSession.updateMany({
          where: { id: impersonationId, endedAt: null },
          data: { endedAt: now },
        });
        await writeAudit(
          tx,
          {
            instituteId,
            userId: onBehalfOf,
            role: "super_admin",
            requestId: rid,
            onBehalfOf,
          },
          {
            action: "platform.impersonation.ended",
            entityType: "impersonation_session",
            entityId: impersonationId,
            occurredAt: now,
          },
        );
        await tx.loginHistory.create({
          data: {
            id: newId(),
            instituteId,
            userId: onBehalfOf,
            identifier: session.user.email ?? "",
            event: "impersonation_end",
            sessionId: session.user.sessionId,
            occurredAt: now,
          },
        });
      },
    );

    // Strip the impersonation claims → super-admin platform view restored.
    await unstable_update({ impersonation: null });

    return ok({ redirectTo: "/institutes" });
  } catch (error) {
    return fail(toEnvelope(error, rid));
  }
}
