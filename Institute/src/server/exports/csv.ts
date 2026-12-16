import {
  cellToText,
  columnKinds,
  type TabularReport,
} from "@/server/exports/tabular";

/**
 * Hand-rolled RFC-4180 CSV streaming writer (03 §9.2 — `csv-stringify` was
 * rejected; the format is 40 lines of code and owning it removes a
 * dependency from the money path).
 *
 * RFC 4180 rules implemented:
 * - records are separated by CRLF (`\r\n`), including after the last record
 *   (trailing CRLF is legal and what Excel emits);
 * - a field is quoted iff it contains a comma, a double quote, CR or LF;
 * - a double quote inside a quoted field is escaped by doubling (`""`).
 *
 * `bom: true` (the default for downloads) prepends the UTF-8 BOM so Excel
 * detects UTF-8 — without it, Urdu/accented names decode as mojibake in
 * Excel's default import path. Programmatic consumers can turn it off.
 *
 * No `server-only` import: the writer is pure and unit-tested; only server
 * modules import it (same stance as rate-limit.ts).
 */

const MUST_QUOTE = /[",\r\n]/;

/** Quote/escape ONE field per RFC 4180. */
export function encodeCsvField(value: string): string {
  if (!MUST_QUOTE.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

/** Encode one record, CRLF-terminated. */
export function encodeCsvRow(fields: readonly string[]): string {
  return `${fields.map(encodeCsvField).join(",")}\r\n`;
}

export interface CsvStreamOptions {
  /** Prepend the UTF-8 BOM (Excel-friendly). Default `true`. */
  bom?: boolean;
}

type RowSource = Iterable<readonly string[]> | AsyncIterable<readonly string[]>;

async function* iterateRows(
  rows: RowSource,
): AsyncGenerator<readonly string[]> {
  yield* rows as AsyncIterable<readonly string[]>;
}

/**
 * Stream records as an encoded `ReadableStream<Uint8Array>` — the direct
 * body for a Route Handler `Response`. Rows are encoded one record at a
 * time; nothing buffers beyond the row in flight.
 */
export function createCsvStream(
  rows: RowSource,
  options?: CsvStreamOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = iterateRows(rows)[Symbol.asyncIterator]();
  let bomPending = options?.bom !== false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (bomPending) {
        bomPending = false;
        controller.enqueue(encoder.encode("\uFEFF"));
        return;
      }
      const next = await iterator.next();
      if (next.done === true) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(encodeCsvRow(next.value)));
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });
}

/**
 * Flatten a `TabularReport` into CSV records: per section — heading record
 * (single field), header record, data rows, totals — with a blank record
 * between sections. Money cells become bare decimal rupees (`"1234.56"`,
 * conversion documented in tabular.ts) so spreadsheets parse numbers.
 */
export function* csvRecordsFromReport(
  report: TabularReport,
): Generator<readonly string[]> {
  let first = true;
  for (const section of report.sections) {
    if (!first) yield [];
    first = false;

    if (section.heading !== undefined) yield [section.heading];
    for (const pair of section.preamble ?? []) yield [pair.label, pair.value];

    const kinds = columnKinds(section.columns);
    yield section.columns.map((column) => column.header);
    for (const row of section.rows) {
      yield row.map((cell, i) => cellToText(cell, kinds[i] ?? "text"));
    }
    if (section.totals !== undefined) {
      yield section.totals.map((cell, i) =>
        cellToText(cell, kinds[i] ?? "text"),
      );
    }
  }
}

/** One-call report → CSV stream used by the export route factory. */
export function csvStreamFromReport(
  report: TabularReport,
  options?: CsvStreamOptions,
): ReadableStream<Uint8Array> {
  return createCsvStream(csvRecordsFromReport(report), options);
}

/** RFC 6266 headers for a CSV download (never cached, 03 §4.2). */
export function csvResponseHeaders(filename: string): HeadersInit {
  const cleaned = filename.replace(/[\r\n"\\/]+/g, " ").trim() || "export";
  const withExt = cleaned.toLowerCase().endsWith(".csv")
    ? cleaned
    : `${cleaned}.csv`;
  const asciiFallback = withExt.replace(/[^\x20-\x7e]/g, "_");
  const disposition =
    asciiFallback === withExt
      ? `attachment; filename="${withExt}"`
      : `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(withExt)}`;
  return {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": disposition,
    "Cache-Control": "private, no-store",
  };
}
