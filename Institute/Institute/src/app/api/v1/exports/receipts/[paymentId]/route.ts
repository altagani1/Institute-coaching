import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { pdfResponseHeaders, renderPdfToStream } from "@/server/pdf/render";
import { ReceiptDocument } from "@/server/pdf/templates/receipt";
import { loadReceiptData } from "@/server/services/fees/receipts";

/**
 * `GET /api/v1/exports/receipts/{paymentId}` — the archival PDF receipt
 * (03 §10.2 fees catalog, 08 §1.7). Session auth + `fees:read` (admins and
 * receptionists; teachers have no fee permissions per ADR-5 row 7). Held or
 * still-provisional payments render with the PROVISIONAL watermark; voided
 * payments with the VOID stamp and reason — money documents are never
 * un-renderable. Online-only by design (counter printing offline uses the
 * print-CSS provisional slip, 08 §0.3).
 */
export const GET = createRoute({
  auth: "session",
  permission: "fees:read",
  rateLimit: "default",
  handler: async ({ session, params, requestId }) => {
    const paymentId = z.uuid().parse(params["paymentId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const data = await loadReceiptData(ctx, paymentId);

    const filename = `receipt-${data.receiptNo ?? data.provisionalNo ?? paymentId}`;
    return new Response(await renderPdfToStream(ReceiptDocument({ data })), {
      headers: pdfResponseHeaders(filename, { disposition: "inline" }),
    });
  },
});
