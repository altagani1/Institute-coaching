import "server-only";

import { StyleSheet, Text, View } from "@react-pdf/renderer";

import { formatPKR } from "@/lib/money";
import {
  cellToText,
  columnKinds,
  type ReportCell,
  type ReportCellKind,
  type ReportColumn,
  type ReportSection,
  type TabularReport,
} from "@/server/exports/tabular";
import { DocShell, KeyValueTable, LetterHead } from "@/server/pdf/components";

/**
 * Generic tabular report template (08 §7.2 PDF-shaped reports): one template
 * renders every catalog report's `TabularReport` — title/subtitle, parameter
 * preamble, and per-section tables with emphasized totals. Document-style
 * reports (student profile, report cards) use multi-section output with
 * `pageBreak` starting each section on a fresh page.
 *
 * pdf-kit rules honored: DocShell is the page shell (NEVER set lineHeight on
 * it — see components.tsx footgun note); money enters as bigint paisa and is
 * formatted here via `formatPKR`; wide grids (attendance registers) shrink
 * the table font instead of overflowing.
 */

const INK = "#111827";
const MUTED = "#6b7280";
const ROW_LINE = "#e5e7eb";

const styles = StyleSheet.create({
  titleBlock: { marginBottom: 8 },
  title: { fontSize: 13, fontWeight: 700 },
  subtitle: { fontSize: 9, color: MUTED, marginTop: 2 },
  preamble: { marginBottom: 8 },
  section: { marginBottom: 14 },
  sectionHeading: {
    fontSize: 10.5,
    fontWeight: 700,
    marginBottom: 4,
    marginTop: 4,
  },
  headerRow: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: INK,
    paddingBottom: 3,
    marginBottom: 1,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: 0.4,
    color: MUTED,
  },
  row: {
    flexDirection: "row",
    borderBottomWidth: 0.5,
    borderBottomColor: ROW_LINE,
    paddingVertical: 2.5,
  },
  totalsRow: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: INK,
    paddingVertical: 3,
    fontWeight: 700,
  },
  footnote: { marginTop: 10, fontSize: 8, color: MUTED },
  emptyNote: { color: MUTED, paddingVertical: 6 },
});

/** Flex weight per column: explicit width wins, else a kind default. */
function columnFlex(column: ReportColumn): number {
  if (column.width !== undefined) return column.width;
  switch (column.kind ?? "text") {
    case "number":
      return 8;
    case "money":
      return 14;
    case "date":
      return 12;
    default:
      return 24;
  }
}

function cellAlign(kind: ReportCellKind): "left" | "right" {
  return kind === "money" || kind === "number" ? "right" : "left";
}

function pdfCellText(cell: ReportCell, kind: ReportCellKind): string {
  if (cell === null) return "";
  if (typeof cell === "bigint") return formatPKR(cell);
  return cellToText(cell, kind);
}

function SectionTable({ section }: { section: ReportSection }) {
  const kinds = columnKinds(section.columns);
  // Wide grids (attendance register day columns) get a smaller face.
  const fontSize =
    section.columns.length > 20 ? 5.5 : section.columns.length > 12 ? 7 : 8.5;

  return (
    <View style={{ fontSize }}>
      <View style={[styles.headerRow, { fontSize: Math.max(fontSize - 1, 5) }]}>
        {section.columns.map((column, index) => (
          <Text
            key={`${index}-${column.header}`}
            style={{
              flex: columnFlex(column),
              textAlign: cellAlign(kinds[index] ?? "text"),
              paddingRight: 3,
            }}
          >
            {column.header}
          </Text>
        ))}
      </View>
      {section.rows.length === 0 ? (
        <Text style={styles.emptyNote}>No rows for the selected filters.</Text>
      ) : (
        section.rows.map((row, rowIndex) => (
          <View key={rowIndex} style={styles.row} wrap={false}>
            {section.columns.map((column, index) => (
              <Text
                key={`${rowIndex}-${index}`}
                style={{
                  flex: columnFlex(column),
                  textAlign: cellAlign(kinds[index] ?? "text"),
                  paddingRight: 3,
                }}
              >
                {pdfCellText(row[index] ?? null, kinds[index] ?? "text")}
              </Text>
            ))}
          </View>
        ))
      )}
      {section.totals !== undefined ? (
        <View style={styles.totalsRow} wrap={false}>
          {section.columns.map((column, index) => (
            <Text
              key={`totals-${index}`}
              style={{
                flex: columnFlex(column),
                textAlign: cellAlign(kinds[index] ?? "text"),
                paddingRight: 3,
              }}
            >
              {pdfCellText(
                section.totals?.[index] ?? null,
                kinds[index] ?? "text",
              )}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export interface TabularReportDocumentProps {
  report: TabularReport;
  /** From `institutes`/`institute_settings` — passed down, never fetched. */
  institute: { name: string; timezone?: string };
  /** Explicit render instant for reproducible tests. */
  generatedAt?: Date;
}

export function TabularReportDocument({
  report,
  institute,
  generatedAt,
}: TabularReportDocumentProps) {
  return (
    <DocShell
      title={report.title}
      size="A4"
      timeZone={institute.timezone ?? "Asia/Karachi"}
      {...(generatedAt !== undefined ? { generatedAt } : {})}
      {...(report.footnote !== undefined
        ? { footerNote: report.footnote }
        : {})}
    >
      <LetterHead instituteName={institute.name} />
      <View style={styles.titleBlock}>
        <Text style={styles.title}>{report.title}</Text>
        {report.subtitle !== undefined ? (
          <Text style={styles.subtitle}>{report.subtitle}</Text>
        ) : null}
      </View>
      {report.preamble !== undefined && report.preamble.length > 0 ? (
        <View style={styles.preamble}>
          <KeyValueTable rows={[...report.preamble]} />
        </View>
      ) : null}
      {report.sections.map((section, index) => (
        <View
          key={index}
          style={styles.section}
          {...(section.pageBreak === true && index > 0 ? { break: true } : {})}
        >
          {section.heading !== undefined ? (
            <Text style={styles.sectionHeading}>{section.heading}</Text>
          ) : null}
          {section.preamble !== undefined && section.preamble.length > 0 ? (
            <View style={styles.preamble}>
              <KeyValueTable rows={[...section.preamble]} />
            </View>
          ) : null}
          <SectionTable section={section} />
        </View>
      ))}
    </DocShell>
  );
}
