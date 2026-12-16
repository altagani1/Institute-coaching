import { PassThrough, Readable } from "node:stream";

import ExcelJS from "exceljs";

import {
  columnKinds,
  paisaToDecimalString,
  type ReportCell,
  type ReportCellKind,
  type TabularReport,
} from "@/server/exports/tabular";

/**
 * exceljs streaming workbook helper (08 §0.3, 03 §9.2): renders a
 * `TabularReport` through `stream.xlsx.WorkbookWriter` into a web
 * `ReadableStream` — rows are committed as they are written, so a 50k-row
 * export never materializes a full workbook in memory.
 *
 * Cell conventions (the writer edge owns ALL conversion, tabular.ts):
 * - **money** — stored as integer paisa `bigint` (ADR-7); written as a
 *   NUMBER in rupees (`paisa / 100`, exact: two decimal digits always fit a
 *   double for any storable amount) with number format `#,##0.00`, so Excel
 *   users can sum columns natively.
 * - **date** — civil `'YYYY-MM-DD'` strings (ADR-8) become real date cells
 *   at UTC midnight with format `dd-mmm-yyyy`; the UTC anchor means the day
 *   can never shift with the viewer's machine timezone.
 * - **number** — written as-is; everything else is text.
 */

const HEADER_FILL: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFF3F4F6" }, // gray-100
};

const DEFAULT_WIDTHS: Record<ReportCellKind, number> = {
  text: 24,
  number: 10,
  money: 14,
  date: 12,
};

const MONEY_FORMAT = "#,##0.00";
const DATE_FORMAT = "dd-mmm-yyyy";

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Paisa bigint → exact rupee number (≤ 2 fraction digits by construction). */
function paisaToRupeeNumber(paisa: bigint): number {
  const value = Number(paisa) / 100;
  // Beyond 2^53 paisa the double is no longer exact — fall back to text via
  // the caller. ~Rs 90 trillion; aggregates never get there (lib/money.ts).
  if (!Number.isSafeInteger(Number(paisa))) {
    throw new RangeError("money cell exceeds Number.MAX_SAFE_INTEGER paisa");
  }
  return value;
}

function xlsxCellValue(
  cell: ReportCell,
  kind: ReportCellKind,
): ExcelJS.CellValue {
  if (cell === null) return null;
  if (typeof cell === "bigint") {
    try {
      return paisaToRupeeNumber(cell);
    } catch {
      return paisaToDecimalString(cell);
    }
  }
  if (kind === "date" && typeof cell === "string" && CIVIL_DATE.test(cell)) {
    return new Date(`${cell}T00:00:00.000Z`);
  }
  return cell;
}

function applyKindFormat(row: ExcelJS.Row, kinds: ReportCellKind[]): void {
  kinds.forEach((kind, index) => {
    const cell = row.getCell(index + 1);
    if (kind === "money") cell.numFmt = MONEY_FORMAT;
    if (kind === "date") cell.numFmt = DATE_FORMAT;
  });
}

/** ≤31 chars, no `[]*?:/\` — the XLSX worksheet-name rules. */
function sheetName(title: string): string {
  const cleaned = title.replace(/[[\]*?:/\\]/g, " ").trim() || "Report";
  return cleaned.length > 31 ? cleaned.slice(0, 31) : cleaned;
}

async function writeReport(
  workbook: ExcelJS.stream.xlsx.WorkbookWriter,
  report: TabularReport,
): Promise<void> {
  const sheet = workbook.addWorksheet(sheetName(report.title));

  // Column widths come from the widest section (usually the only one).
  const widths: number[] = [];
  for (const section of report.sections) {
    section.columns.forEach((column, index) => {
      const width = column.width ?? DEFAULT_WIDTHS[column.kind ?? "text"];
      widths[index] = Math.max(widths[index] ?? 0, width);
    });
  }
  sheet.columns = widths.map((width) => ({ width }));

  const titleRow = sheet.addRow([report.title]);
  titleRow.font = { bold: true, size: 14 };
  titleRow.commit();
  if (report.subtitle !== undefined) {
    const row = sheet.addRow([report.subtitle]);
    row.font = { color: { argb: "FF6B7280" } };
    row.commit();
  }
  for (const pair of report.preamble ?? []) {
    const row = sheet.addRow([pair.label, pair.value]);
    row.getCell(1).font = { bold: true };
    row.commit();
  }
  sheet.addRow([]).commit();

  for (const section of report.sections) {
    if (section.heading !== undefined) {
      const row = sheet.addRow([section.heading]);
      row.font = { bold: true, size: 12 };
      row.commit();
    }
    for (const pair of section.preamble ?? []) {
      const row = sheet.addRow([pair.label, pair.value]);
      row.getCell(1).font = { bold: true };
      row.commit();
    }

    const kinds = columnKinds(section.columns);
    const header = sheet.addRow(section.columns.map((c) => c.header));
    header.font = { bold: true };
    header.eachCell((cell) => {
      cell.fill = HEADER_FILL;
      cell.border = { bottom: { style: "thin" } };
    });
    header.commit();

    for (const dataRow of section.rows) {
      const row = sheet.addRow(
        dataRow.map((cell, i) => xlsxCellValue(cell, kinds[i] ?? "text")),
      );
      applyKindFormat(row, kinds);
      row.commit();
    }
    if (section.totals !== undefined) {
      const row = sheet.addRow(
        section.totals.map((cell, i) =>
          xlsxCellValue(cell, kinds[i] ?? "text"),
        ),
      );
      row.font = { bold: true };
      row.eachCell((cell) => {
        cell.border = { top: { style: "thin" } };
      });
      applyKindFormat(row, kinds);
      row.commit();
    }
    sheet.addRow([]).commit();
  }

  sheet.commit();
  await workbook.commit();
}

/**
 * Render a report as a streaming XLSX body. The workbook writes into a
 * PassThrough; a commit failure destroys the stream so the client sees a
 * broken download instead of a silently truncated valid-looking file.
 */
export function xlsxStreamFromReport(
  report: TabularReport,
): ReadableStream<Uint8Array> {
  const passthrough = new PassThrough();
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: passthrough,
    useStyles: true,
    useSharedStrings: false,
  });
  workbook.creator = "Institute-ERP";

  writeReport(workbook, report).catch((error: unknown) => {
    passthrough.destroy(
      error instanceof Error ? error : new Error(String(error)),
    );
  });

  // Node's web-stream type is assignable to the lib ReadableStream now that
  // tsconfig includes the webworker lib (Stage H service-worker types).
  return Readable.toWeb(passthrough);
}

/** Collect the stream into a Buffer — tests and storage uploads. */
export async function xlsxBufferFromReport(
  report: TabularReport,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = xlsxStreamFromReport(report).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** RFC 6266 headers for an XLSX download (never cached, 03 §4.2). */
export function xlsxResponseHeaders(filename: string): HeadersInit {
  const cleaned = filename.replace(/[\r\n"\\/]+/g, " ").trim() || "export";
  const withExt = cleaned.toLowerCase().endsWith(".xlsx")
    ? cleaned
    : `${cleaned}.xlsx`;
  const asciiFallback = withExt.replace(/[^\x20-\x7e]/g, "_");
  const disposition =
    asciiFallback === withExt
      ? `attachment; filename="${withExt}"`
      : `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(withExt)}`;
  return {
    "Content-Type": XLSX_MIME,
    "Content-Disposition": disposition,
    "Cache-Control": "private, no-store",
  };
}
