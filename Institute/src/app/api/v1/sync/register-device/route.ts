import { RegisterDeviceRequestSchema } from "@/lib/sync-protocol";
import { createRoute } from "@/server/http/create-route";
import { registerDevice } from "@/server/services/sync";

/**
 * POST /api/v1/sync/register-device (sync-decision §5/§7, 03 §10.3).
 *
 * Auth: device JWT WITHOUT a device binding yet (`/api/v1/auth/token` mints
 * one from the session before registration). Issues `deviceId` (uuidv7) +
 * a 4-char base32 `deviceCode` unique per institute, plus the scope/epoch/
 * version-gate values that initialize the client's `sync_state`.
 * Rate limit: 5/hour per user (03 §6 — device churn is rare).
 */
export const POST = createRoute({
  auth: "device-jwt",
  rateLimit: "sync-register-device",
  body: RegisterDeviceRequestSchema,
  handler: ({ device, body, requestId }) =>
    registerDevice(device, body, requestId),
});
