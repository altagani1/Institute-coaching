import "server-only";

import { Readable } from "node:stream";

import { renderToBuffer, renderToStream } from "@react-pdf/renderer";

import { registerFonts } from "./fonts";

import type { DocumentProps } from "@react-pdf/renderer";
import type { ReactElement } from "react";

/**
 * Render entry points for the single PDF engine (03 §9.2). Both register the
 * bundled fonts first (idempotent), so callers never touch fonts.ts directly.
 *
 * PDFs are produced ONLY inside `/api/v1/exports/*` Route Handlers and
 * server-side jobs (e.g. payslip render at pay time) — never on the client
 * (offline provisional receipts are print-CSS, 08 §0.3).
 */

/** A composed template element — the return value of a `DocShell`-based template. */
export type PdfDocumentElement = ReactElement<DocumentProps>;

/**
 * Render to a web `ReadableStream` for streaming `Response` bodies in Route
 * Handlers — multi-page documents never buffer fully in memory:
 *
 *   return new Response(await renderPdfToStream(doc), {
 *     headers: pdfResponseHeaders("receipt-RCP-000123.pdf"),
 *   });
 */
export async function renderPdfToStream(
  doc: PdfDocumentElement,
): Promise<ReadableStream<Uint8Array>> {
  registerFonts();
  const nodeStream = await renderToStream(doc);
  // react-pdf types the result as NodeJS.ReadableStream, but it is a Node
  // Readable (pdfkit's output stream); adapt it to the web stream Response
  // expects (assignable since tsconfig gained the webworker lib, Stage H).
  return Readable.toWeb(nodeStream as Readable);
}

/** Render fully to a Buffer — for tests, storage uploads (`pdf_file_id`), and email attachments. */
export async function renderPdfToBuffer(
  doc: PdfDocumentElement,
): Promise<Buffer> {
  registerFonts();
  return renderToBuffer(doc);
}

// ---------------------------------------------------------------------------
// Response header helpers
// ---------------------------------------------------------------------------

/**
 * RFC 6266 `Content-Disposition` for a PDF download. Non-ASCII (Urdu names)
 * goes in the RFC 5987 `filename*` parameter with an ASCII fallback; header
 * injection characters are stripped. `.pdf` is appended when missing.
 */
export function pdfContentDisposition(
  filename: string,
  disposition: "attachment" | "inline" = "attachment",
): string {
  const cleaned = filename.replace(/[\r\n"\\/]+/g, " ").trim();
  const named = cleaned === "" ? "document" : cleaned;
  const withExt = named.toLowerCase().endsWith(".pdf") ? named : `${named}.pdf`;

  // ASCII fallback for the plain `filename` parameter.
  const asciiFallback = withExt.replace(/[^\x20-\x7e]/g, "_");
  if (asciiFallback === withExt) {
    return `${disposition}; filename="${withExt}"`;
  }
  const encoded = encodeURIComponent(withExt);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** Complete headers for a PDF `Response` from a Route Handler. */
export function pdfResponseHeaders(
  filename: string,
  options?: { disposition?: "attachment" | "inline" },
): HeadersInit {
  return {
    "Content-Type": "application/pdf",
    "Content-Disposition": pdfContentDisposition(
      filename,
      options?.disposition ?? "attachment",
    ),
    // Financial documents are per-request, permissioned artifacts.
    "Cache-Control": "private, no-store",
  };
}
