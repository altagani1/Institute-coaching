import { newId } from "@/lib/ids";
import { authTx } from "@/server/auth/db";
import type {
  RefreshSessionRow,
  RefreshTokenStore,
  RotateUpdate,
} from "@/server/auth/refresh";

/**
 * Prisma-backed {@link RefreshTokenStore} over the `sessions` +
 * `login_history` tables (04 §1.7). Each operation runs in an `authTx`
 * (platform GUC) transaction — rotation must survive the production
 * `app_runtime` role's RLS.
 */
export const prismaRefreshStore: RefreshTokenStore = {
  async find(sessionId: string): Promise<RefreshSessionRow | null> {
    return authTx(async (tx) => {
      const row = await tx.session.findUnique({
        where: { id: sessionId },
        select: {
          id: true,
          userId: true,
          instituteId: true,
          refreshTokenHash: true,
          previousTokenHash: true,
          previousValidUntil: true,
          rotationCount: true,
          absoluteExpiresAt: true,
          revokedAt: true,
        },
      });
      return row;
    });
  },

  async rotate(sessionId: string, update: RotateUpdate): Promise<void> {
    await authTx(async (tx) => {
      await tx.session.update({
        where: { id: sessionId },
        data: {
          refreshTokenHash: update.refreshTokenHash,
          previousTokenHash: update.previousTokenHash,
          previousValidUntil: update.previousValidUntil,
          rotationCount: { increment: 1 },
          lastUsedAt: update.lastUsedAt,
          ...(update.ip ? { ip: update.ip } : {}),
          ...(update.userAgent ? { userAgent: update.userAgent } : {}),
        },
      });
    });
  },

  async revoke(sessionId: string, reason: string, at: Date): Promise<void> {
    await authTx(async (tx) => {
      await tx.session.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: at, revokeReason: reason },
      });
    });
  },

  async recordEvent(entry): Promise<void> {
    await authTx(async (tx) => {
      await tx.loginHistory.create({
        data: {
          id: newId(),
          instituteId: entry.instituteId,
          userId: entry.userId,
          identifier: entry.identifier,
          event: "refresh_reused",
          sessionId: entry.sessionId,
          ip: entry.ip ?? null,
          userAgent: entry.userAgent ?? null,
          occurredAt: entry.occurredAt,
        },
      });
    });
  },
};
