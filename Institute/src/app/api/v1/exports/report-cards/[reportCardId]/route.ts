import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { pdfResponseHeaders, renderPdfToStream } from "@/server/pdf/render";
import { ReportCardDocument } from "@/server/pdf/templates/report-card";
import { loadReportCardData } from "@/server/services/marks/report-card";

/**
 * `GET /api/v1/exports/report-cards/{reportCardId}` (03 §10.2 exports
 * catalog): the on-demand report-card PDF, keyed by the `report_cards` row —
 * `uq_report_cards_test_session_id_student_id` makes it exactly one card per
 * (session, student). Route gate is `marks:read`; the service applies the
 * real data scope (teacher `(own)` via `teacher_assignments`) and refuses
 * unpublished cards (`MRK_RESULTS_NOT_PUBLISHED`). Rendering reads only the
 * FROZEN snapshot (08 §6.5); batch/gazette exports ride the separate
 * `GET /api/v1/exports/{reportKey}` pipeline.
 */
export const GET = createRoute({
  auth: "session",
  permission: "marks:read",
  rateLimit: "exports",
  handler: async ({ session, params, requestId }) => {
    const reportCardId = z.uuid().parse(params["reportCardId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const data = await loadReportCardData(ctx, reportCardId);

    const doc = ReportCardDocument(data);
    const filename = `report-card-${data.studentName.replace(/\s+/g, "-")}-${data.snapshot.session.name.replace(/\s+/g, "-")}`;
    return new Response(await renderPdfToStream(doc), {
      headers: pdfResponseHeaders(filename),
    });
  },
});
