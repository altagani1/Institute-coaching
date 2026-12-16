import type { NextRequest } from "next/server";

import { AppError, toEnvelope } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { createExportRoute } from "@/server/exports/route-factory";
import type { RouteHandler } from "@/server/http/create-route";
import { REPORT_DEFINITIONS } from "@/server/services/reports/catalog";

/**
 * `GET /api/v1/exports/{reportKey}` — the single export inventory
 * (03 §10.2): every catalog report streams through here with `?format=` +
 * report filters. Each key's handler is built once at module load by
 * `createExportRoute` (session auth, `exports` rate limit, per-key
 * permission/role stack, Zod params, audit, format negotiation).
 *
 * Deeper static routes (`receipts/{paymentId}`, `salary-slips/{payslipId}`,
 * `papers/{paperId}`, `report-cards/{sessionId}`) are separate module-owned
 * handlers — Next matches them before this dynamic segment.
 */

const HANDLERS: ReadonlyMap<string, RouteHandler> = new Map(
  REPORT_DEFINITIONS.map((definition) => [
    definition.meta.key,
    createExportRoute(definition),
  ]),
);

interface RouteContext {
  params?: Promise<{ reportKey?: string }>;
}

export async function GET(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const params = context.params === undefined ? {} : await context.params;
  const handler = HANDLERS.get(params.reportKey ?? "");
  if (handler === undefined) {
    const requestId = request.headers.get("x-request-id") ?? newId();
    const error = new AppError(
      "RPT_UNKNOWN_REPORT",
      `Unknown report key '${params.reportKey ?? ""}'.`,
      404,
    );
    return Response.json(toEnvelope(error, requestId), {
      status: 404,
      headers: { "x-request-id": requestId },
    });
  }
  return handler(request, context);
}
