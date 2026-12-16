import zlib from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  pdfContentDisposition,
  pdfResponseHeaders,
  renderPdfToBuffer,
  renderPdfToStream,
} from "./render";
import { SampleDocument } from "./sample";

const FIXED_INSTANT = new Date("2026-07-26T09:30:00Z");

describe("renderPdfToBuffer", () => {
  it("renders the sample document to a real PDF with fonts embedded", async () => {
    const buffer = await renderPdfToBuffer(
      <SampleDocument generatedAt={FIXED_INSTANT} />,
    );

    // PDF magic bytes + trailer.
    expect(buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(buffer.toString("latin1")).toContain("%%EOF");

    // Non-trivial size: a text-only PDF without embedded fonts is a few KB;
    // the subsetted Inter regular+bold push it well past this floor.
    expect(buffer.length).toBeGreaterThan(20_000);

    // The embedded font program shows up as a subset BaseFont name
    // (e.g. /ABCDEF+Inter-Regular), proving we are not silently falling back
    // to a standard PDF font.
    const raw = buffer.toString("latin1");
    expect(raw).toContain("Inter-Regular");
    expect(raw).toContain("Inter-Bold");
  });

  it("draws every element on the page (fixed-footer off-page regression)", async () => {
    // Regression pin: a unitless `lineHeight` on the Page style makes
    // react-pdf 4.5.1 place absolutely-positioned `fixed` elements (footer,
    // StatusStamp) thousands of points below the page — the PDF "contains"
    // the text but prints blank. Assert no draw op is translated off-canvas.
    const buffer = await renderPdfToBuffer(
      <SampleDocument generatedAt={FIXED_INSTANT} />,
    );
    const raw = buffer.toString("latin1");
    const offPage: string[] = [];
    for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
      let content: string;
      try {
        content = zlib
          .inflateSync(Buffer.from(match[1] ?? "", "latin1"))
          .toString("latin1");
      } catch {
        continue; // not a flate stream (font program etc.)
      }
      for (const op of content.matchAll(/1 0 0 1 [\d.-]+ (-[\d.]+) cm/g)) {
        // A5 is 595pt tall; anything translated further than a page height
        // below the origin can never be visible.
        if (Number(op[1]) < -600) offPage.push(op[0]);
      }
    }
    expect(offPage).toEqual([]);
  });

  it("is idempotent across renders (font registration runs once)", async () => {
    const first = await renderPdfToBuffer(
      <SampleDocument generatedAt={FIXED_INSTANT} />,
    );
    const second = await renderPdfToBuffer(
      <SampleDocument generatedAt={FIXED_INSTANT} />,
    );
    expect(second.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    // Same document, same fonts — sizes stay in the same ballpark (guards
    // against duplicate font registration bloating later renders).
    expect(Math.abs(second.length - first.length)).toBeLessThan(2_048);
  });
});

describe("renderPdfToStream", () => {
  it("returns a web ReadableStream carrying the same PDF bytes", async () => {
    const stream = await renderPdfToStream(
      <SampleDocument generatedAt={FIXED_INSTANT} />,
    );
    expect(stream).toBeInstanceOf(ReadableStream);

    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const buffer = Buffer.concat(chunks);
    expect(buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(buffer.length).toBeGreaterThan(20_000);
  });
});

describe("pdfContentDisposition", () => {
  it("quotes plain ASCII filenames and appends .pdf when missing", () => {
    expect(pdfContentDisposition("receipt-RCP-000123")).toBe(
      'attachment; filename="receipt-RCP-000123.pdf"',
    );
    expect(pdfContentDisposition("receipt.pdf", "inline")).toBe(
      'inline; filename="receipt.pdf"',
    );
  });

  it("adds an RFC 5987 filename* with ASCII fallback for non-ASCII names", () => {
    const header = pdfContentDisposition("رسید-123.pdf");
    expect(header).toMatch(/^attachment; filename="_+-123\.pdf"; filename\*=UTF-8''/);
    expect(header).toContain(encodeURIComponent("رسید-123.pdf"));
  });

  it("strips header-injection characters and never emits an empty filename", () => {
    expect(pdfContentDisposition('a"\r\nSet-Cookie: x=1')).toBe(
      'attachment; filename="a Set-Cookie: x=1.pdf"',
    );
    expect(pdfContentDisposition("  ")).toBe(
      'attachment; filename="document.pdf"',
    );
  });
});

describe("pdfResponseHeaders", () => {
  it("returns PDF content type, disposition and no-store cache policy", () => {
    expect(pdfResponseHeaders("slip", { disposition: "inline" })).toEqual({
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="slip.pdf"',
      "Cache-Control": "private, no-store",
    });
  });
});
