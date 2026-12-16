import { AppError } from "@/lib/errors";
import type { Paisa } from "@/lib/money";

/**
 * The tabular report contract (08 §7.1/§7.2, 03 §10.2): every report
 * resolver in `src/server/services/reports/` produces ONE serializable
 * `TabularReport`, and each writer (CSV / XLSX / PDF) renders that same
 * shape — resolvers never know which format was negotiated.
 *
 * Cell typing follows the codebase's value doctrine:
 * - `money` cells are integer paisa `bigint` (ADR-7). CSV/XLSX convert to
 *   decimal rupees at the writer edge (documented there); PDF uses
 *   `formatPKR`.
 * - `date` cells are civil `'YYYY-MM-DD'` strings (ADR-8). XLSX turns them
 *   into real date cells at UTC midnight; CSV/PDF print them as-is.
 * - `number` cells are plain finite numbers; `text` is everything else.
 */

export { EXPORT_FORMATS, type ExportFormat } from "@/lib/report-catalog";

export type ReportCellKind = "text" | "number" | "money" | "date";

export interface ReportColumn {
  header: string;
  kind?: ReportCellKind;
  /** XLSX column width (chars); PDF flex weight is derived from it. */
  width?: number;
}

/** `null` renders as an empty cell in every format. */
export type ReportCell = string | number | bigint | null;

export interface ReportKeyValue {
  label: string;
  value: string;
}

export interface ReportSection {
  /** Optional section heading row (multi-section reports). */
  heading?: string;
  /** Label/value pairs rendered before the table (document-style reports). */
  preamble?: readonly ReportKeyValue[];
  columns: readonly ReportColumn[];
  rows: readonly (readonly ReportCell[])[];
  /** Emphasized footer row, aligned with `columns` (Σ totals). */
  totals?: readonly ReportCell[];
  /** PDF: start this section on a fresh page (batch report cards). */
  pageBreak?: boolean;
}

export interface TabularReport {
  /** Catalog report key — used for filenames and audit rows. */
  key: string;
  title: string;
  subtitle?: string;
  /** Report-level label/value pairs (parameters echo, document headers). */
  preamble?: readonly ReportKeyValue[];
  sections: readonly ReportSection[];
  /** Footer note, e.g. the P&L cash-basis statement (08 Open Q7). */
  footnote?: string;
}

/** 08 §7.1 row cap — beyond this the export must ask for a narrower range. */
export const MAX_EXPORT_ROWS = 50_000;

export function reportRowCount(report: TabularReport): number {
  return report.sections.reduce((sum, section) => sum + section.rows.length, 0);
}

/** Throws `RPT_RANGE_TOO_LARGE` (400) when a report exceeds the row cap. */
export function assertExportSize(report: TabularReport): void {
  const rows = reportRowCount(report);
  if (rows > MAX_EXPORT_ROWS) {
    throw new AppError(
      "RPT_RANGE_TOO_LARGE",
      "This report exceeds the export row cap — narrow the date range or filters.",
      400,
      { details: { rows, maxRows: MAX_EXPORT_ROWS } },
    );
  }
}

/** Paisa → decimal-rupee string (`123456n` → `"1234.56"`) for CSV cells. */
export function paisaToDecimalString(paisa: Paisa): string {
  const negative = paisa < 0n;
  const abs = negative ? -paisa : paisa;
  const rupees = abs / 100n;
  const fraction = abs % 100n;
  return `${negative ? "-" : ""}${rupees}.${fraction.toString().padStart(2, "0")}`;
}

/**
 * Uniform plain-text projection of a cell (CSV cells, PDF non-money cells).
 * Money becomes a bare decimal so spreadsheets parse it as a number.
 */
export function cellToText(cell: ReportCell, kind: ReportCellKind): string {
  if (cell === null) return "";
  if (typeof cell === "bigint") return paisaToDecimalString(cell);
  if (typeof cell === "number") {
    return Number.isInteger(cell) ? String(cell) : cell.toFixed(2);
  }
  if (kind === "money" && cell === "") return "";
  return cell;
}

/** Column kinds with the `text` default applied. */
export function columnKinds(
  columns: readonly ReportColumn[],
): ReportCellKind[] {
  return columns.map((column) => column.kind ?? "text");
}
