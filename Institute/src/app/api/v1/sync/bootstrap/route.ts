import { BootstrapRequestSchema } from "@/lib/sync-protocol";
import { createRoute } from "@/server/http/create-route";
import { bootstrapTable } from "@/server/services/sync";

/**
 * POST /api/v1/sync/bootstrap (sync-decision §5, graft G3) — chunked
 * per-table snapshot for first login, epoch bumps and scope resets. Tables
 * outside the caller's role bucket are a deterministic 403.
 * Rate limit: 6/10 min per device (abuse = table scans).
 */
export const POST = createRoute({
  auth: "device-jwt",
  rateLimit: "sync-bootstrap",
  body: BootstrapRequestSchema,
  handler: ({ device, body, requestId }) =>
    bootstrapTable(device, body, requestId),
});
