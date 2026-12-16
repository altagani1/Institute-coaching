import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { pdfResponseHeaders, renderPdfToStream } from "@/server/pdf/render";
import { PaperDocument } from "@/server/pdf/templates/paper";
import { loadPaperPrintData } from "@/server/services/question-bank/print";

/**
 * `GET /api/v1/exports/papers/{paperId}` (03 §10.2, 08 §4.3): the printed
 * question paper; `?key=1` streams the SEPARATE answer-key artifact. Session
 * auth + `question-bank:read` (teachers: own subjects via the service's
 * scope check); drafts 409 (`QBK_PAPER_NOT_FINALIZED`); every download is
 * audit-logged (`question-bank.paper.printed`). Category O — this whole
 * surface is online-only, and paper content never exists in any mirror.
 */
export const GET = createRoute({
  auth: "session",
  permission: "question-bank:read",
  rateLimit: "exports",
  query: z.object({ key: z.enum(["0", "1"]).default("0") }),
  handler: async ({ session, params, query, requestId }) => {
    const paperId = z.uuid().parse(params["paperId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const answerKey = query.key === "1";
    const { data, filename } = await loadPaperPrintData(ctx, paperId, {
      answerKey,
    });

    return new Response(
      await renderPdfToStream(PaperDocument({ data, answerKey })),
      { headers: pdfResponseHeaders(filename, { disposition: "inline" }) },
    );
  },
});
