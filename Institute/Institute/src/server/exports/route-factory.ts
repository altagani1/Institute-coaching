import { AppError, forbiddenError } from "@/lib/errors";
import type { ExportFormat } from "@/lib/report-catalog";
import {
  requirePermission,
  tenantContextFromSession,
} from "@/server/dal/context";
import type { TenantContext } from "@/server/db/tenant";
import { withTenantTransaction } from "@/server/db/rls";
import { csvResponseHeaders, csvStreamFromReport } from "@/server/exports/csv";
import { assertExportSize, type TabularReport } from "@/server/exports/tabular";
import {
  xlsxResponseHeaders,
  xlsxStreamFromReport,
} from "@/server/exports/xlsx";
import { createRoute, type RouteHandler } from "@/server/http/create-route";
import { pdfResponseHeaders, renderPdfToStream } from "@/server/pdf/render";
import { TabularReportDocument } from "@/server/pdf/templates/tabular-report";
import { writeAudit } from "@/server/services/audit";
import type { ReportDefinition } from "@/server/services/reports/catalog";
import { loadInstituteMeta } from "@/server/services/reports/shared";

/**
 * Shared export route factory (08 §7.1, 03 §10.2 `GET
 * /api/v1/exports/{reportKey}`): wraps `createRoute` session auth with the
 * per-report authorization stack and `?format=` negotiation, then streams
 * the negotiated writer's output. One pipeline for every catalog key:
 *
 *   session → rate limit (`exports`, 10/min/user) → `reports:read` + the
 *   key's base permissions + the key's role list (receptionist:
 *   fees/admissions keys only; teacher: own-scope keys — data scoping
 *   happens inside the resolver) → Zod params → resolve → row cap →
 *   audit (`reports.export.generated`) → stream (never cached, 03 §4.2).
 */

function negotiateFormat(
  request: Request,
  formats: readonly ExportFormat[],
): ExportFormat {
  const raw = new URL(request.url).searchParams.get("format");
  if (raw === null) {
    const first = formats[0];
    if (first === undefined) {
      throw new AppError("INT_UNEXPECTED", "Report offers no formats.", 500);
    }
    return first;
  }
  const format = raw.toLowerCase();
  if (!(formats as readonly string[]).includes(format)) {
    throw new AppError(
      "VAL_INVALID_INPUT",
      `Format '${raw}' is not available for this report.`,
      400,
      { details: { formats } },
    );
  }
  return format as ExportFormat;
}

function authorize(ctx: TenantContext, definition: ReportDefinition): void {
  requirePermission(ctx, "reports:read");
  for (const permission of definition.permissions) {
    requirePermission(ctx, permission);
  }
  // 08 §7.2 role rows are NARROWER than the base permissions (receptionist
  // holds attendance:read yet gets no attendance reports) — enforce per key.
  if (!definition.meta.roles.includes(ctx.role)) {
    throw forbiddenError("Your role does not include this report.");
  }
}

function streamResponse(
  report: TabularReport,
  format: ExportFormat,
  filename: string,
  institute: { name: string; timezone: string },
): Promise<Response> {
  switch (format) {
    case "csv":
      return Promise.resolve(
        new Response(csvStreamFromReport(report), {
          headers: csvResponseHeaders(filename),
        }),
      );
    case "xlsx":
      return Promise.resolve(
        new Response(xlsxStreamFromReport(report), {
          headers: xlsxResponseHeaders(filename),
        }),
      );
    case "pdf":
      return renderPdfToStream(
        TabularReportDocument({ report, institute }),
      ).then(
        (stream) =>
          new Response(stream, { headers: pdfResponseHeaders(filename) }),
      );
  }
}

/**
 * Build the Route Handler for ONE catalog definition. The `[reportKey]`
 * route dispatches into a map of these — `createExportRoute` stays the
 * per-key seam so a bespoke export (receipts, salary slips) could reuse it.
 */
export function createExportRoute(definition: ReportDefinition): RouteHandler {
  return createRoute({
    auth: "session",
    rateLimit: "exports",
    handler: async ({ request, session, requestId }) => {
      const ctx = tenantContextFromSession(session, requestId);
      authorize(ctx, definition);

      const format = negotiateFormat(request, definition.meta.formats);
      const params: unknown = definition.params.parse(
        Object.fromEntries(new URL(request.url).searchParams),
      );

      const institute = await loadInstituteMeta(ctx);
      const report = await definition.resolve(ctx, params, {
        today: institute.today,
      });
      assertExportSize(report);

      // Every export is audit-logged (08 §7.1): key + params + format.
      // entity_id is a uuid column and a report has no row — the key rides
      // in `after.reportKey` (the entity index still works via entityType).
      await withTenantTransaction(ctx, (tx) =>
        writeAudit(tx, ctx, {
          action: "reports.export.generated",
          entityType: "report",
          entityId: null,
          after: {
            reportKey: definition.meta.key,
            format,
            params: params as Record<string, string>,
          },
        }),
      );

      const filename = `${definition.meta.key}-${institute.today}`;
      return streamResponse(report, format, filename, {
        name: institute.name,
        timezone: institute.timezone,
      });
    },
  });
}
