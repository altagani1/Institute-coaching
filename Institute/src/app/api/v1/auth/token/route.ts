import { z } from "zod";

import { AppError } from "@/lib/errors";
import { authTx } from "@/server/auth/db";
import { mintDeviceToken } from "@/server/auth/device-token";
import { createRoute } from "@/server/http/create-route";

/**
 * POST /api/v1/auth/token (04 §1.6) — exchanges a valid Auth.js session
 * cookie for a short-lived DEVICE bearer JWT (`aud: 'sync'`) for the sync
 * engine's Authorization header. 15-minute TTL, HS256-signed with
 * AUTH_SECRET, device-bound when a registered deviceId is supplied.
 * Rate limit: 10/min per session (03 §6).
 */

const bodySchema = z.object({
  deviceId: z.uuid().optional(),
});

export const POST = createRoute({
  auth: "session",
  rateLimit: "auth-token",
  body: bodySchema,
  handler: async ({ session, body }) => {
    const { user } = session;

    // Device binding (04 §1.6): the did claim must reference a registered,
    // unrevoked device belonging to this user.
    let deviceId: string | undefined;
    if (body.deviceId !== undefined) {
      const device = await authTx((tx) =>
        tx.syncDevice.findFirst({
          where: { id: body.deviceId, userId: user.id },
          select: { id: true, revokedAt: true },
        }),
      );
      if (device === null || device.revokedAt !== null) {
        throw new AppError(
          "AUTH_DEVICE_REVOKED",
          "This device is not registered for sync. Register it again.",
          403,
        );
      }
      deviceId = device.id;
    }

    // Scope version for the offline pull buckets (sync-decision §5).
    const scope = await authTx((tx) =>
      tx.syncScopeVersion.findUnique({
        where: { userId: user.id },
        select: { scopeVersion: true },
      }),
    );

    const { token, expiresAt } = await mintDeviceToken({
      userId: user.id,
      instituteId: user.instituteId,
      role: user.role,
      sessionId: user.sessionId,
      permissionsVersion: user.permissionsVersion,
      scopeVersion: scope?.scopeVersion ?? 1,
      ...(deviceId !== undefined ? { deviceId } : {}),
    });

    return {
      token,
      tokenType: "Bearer",
      expiresAt: expiresAt.toISOString(),
    };
  },
});
