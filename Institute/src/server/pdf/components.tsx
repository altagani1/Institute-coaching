import "server-only";

import { Document, Page, StyleSheet, Text, View } from "@react-pdf/renderer";

import { formatPKR, type Paisa } from "@/lib/money";

import { PDF_FONT_FAMILY, PDF_FONT_FAMILY_MONO } from "./fonts";

import type { ReactNode } from "react";

/**
 * Shared PDF component kit (03 §9.2, 08 §0.3): the base every document
 * template (`src/server/pdf/templates/*` — receipts, payslips, report cards,
 * papers, report exports) composes instead of hand-rolling layout.
 *
 * Conventions:
 * - Money enters as integer paisa (`bigint`, ADR-7) and is formatted here via
 *   `formatPKR` — templates never pre-format amounts.
 * - Components take plain props (institute name, numbers, rows) — they never
 *   fetch. Callers read `institute_settings` etc. and pass values down.
 * - Units are PDF points (react-pdf default).
 */

// ---------------------------------------------------------------------------
// Palette + shared styles
// ---------------------------------------------------------------------------

const INK = "#111827"; // gray-900
const MUTED = "#6b7280"; // gray-500
const ROW_LINE = "#e5e7eb"; // gray-200

const PAGE_SIZES = {
  A4: { paddingHorizontal: 40, paddingTop: 36, paddingBottom: 48 },
  A5: { paddingHorizontal: 28, paddingTop: 24, paddingBottom: 44 },
} as const;

export type PdfPageSize = keyof typeof PAGE_SIZES;

const styles = StyleSheet.create({
  // FOOTGUN (verified against @react-pdf/renderer 4.5.1): do NOT set
  // `lineHeight` on the Page style — an inherited unitless lineHeight throws
  // absolutely-positioned `fixed` elements (the footer, StatusStamp)
  // thousands of points off-page during the fixed-element layout pass. Set
  // lineHeight on individual Text styles if a template needs it.
  page: {
    fontFamily: PDF_FONT_FAMILY,
    fontSize: 9.5,
    fontWeight: 400,
    color: INK,
  },
  footer: {
    position: "absolute",
    bottom: 18,
    flexDirection: "row",
    justifyContent: "space-between",
    fontSize: 7.5,
    color: MUTED,
  },

  letterHead: {
    alignItems: "center",
    borderBottomWidth: 1.5,
    borderBottomColor: INK,
    paddingBottom: 8,
    marginBottom: 12,
  },
  letterHeadName: { fontSize: 15, fontWeight: 700 },
  letterHeadMeta: { fontSize: 8.5, color: MUTED, marginTop: 2 },

  kvRow: { flexDirection: "row", marginBottom: 3 },
  kvLabel: { width: "38%", color: MUTED },
  kvValue: { flex: 1 },

  itemsTable: { marginTop: 8 },
  itemsHeader: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: INK,
    paddingBottom: 3,
    marginBottom: 2,
    fontSize: 7.5,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    color: MUTED,
  },
  itemsRow: {
    flexDirection: "row",
    borderBottomWidth: 0.5,
    borderBottomColor: ROW_LINE,
    paddingVertical: 3,
  },
  colIndex: { width: 18 },
  colDescription: { flex: 1, paddingRight: 6 },
  colQty: { width: 30, textAlign: "right", paddingRight: 6 },
  colAmount: { width: 80, textAlign: "right" },

  totals: { alignSelf: "flex-end", width: 200, marginTop: 8 },
  totalsRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 2,
  },
  totalsEmphasis: {
    borderTopWidth: 1,
    borderTopColor: INK,
    marginTop: 2,
    paddingTop: 4,
    fontSize: 11,
    fontWeight: 700,
  },

  signatureRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 36,
    gap: 24,
  },
  signatureCell: {
    flex: 1,
    maxWidth: 150,
    borderTopWidth: 0.75,
    borderTopColor: INK,
    paddingTop: 4,
    textAlign: "center",
    fontSize: 8,
    color: MUTED,
  },

  monoBadge: {
    alignSelf: "flex-start",
    borderWidth: 0.75,
    borderColor: INK,
    borderRadius: 2,
    paddingHorizontal: 6,
    paddingVertical: 2,
    fontFamily: PDF_FONT_FAMILY_MONO,
    fontSize: 10,
  },

  stampLayer: {
    position: "absolute",
    top: "42%",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  stampBox: {
    transform: "rotate(-18deg)",
    opacity: 0.16,
    borderWidth: 3,
    borderRadius: 6,
    paddingHorizontal: 16,
    paddingVertical: 4,
  },
  stampText: {
    fontSize: 34,
    fontWeight: 700,
    letterSpacing: 6,
  },
});

// ---------------------------------------------------------------------------
// DocShell
// ---------------------------------------------------------------------------

export interface DocShellProps {
  /** PDF metadata title (also useful for browser tab display). */
  title: string;
  size?: PdfPageSize;
  /** Render instant shown in the footer. Defaults to `new Date()` — pass an explicit value where reproducible output matters (tests). */
  generatedAt?: Date;
  /** IANA zone the footer timestamp is displayed in (`institute_settings.timezone`). */
  timeZone?: string;
  /** Optional extra footer line, e.g. the provisional-receipt disclaimer. */
  footerNote?: string;
  children: ReactNode;
}

function formatGeneratedAt(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-PK", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(instant);
}

/**
 * Document + single auto-wrapping Page with margins and a fixed footer
 * (generated-at + page numbers). Every template starts here:
 *
 *   <DocShell title="Receipt RCP-000123" size="A5">…</DocShell>
 */
export function DocShell({
  title,
  size = "A4",
  generatedAt,
  timeZone = "Asia/Karachi",
  footerNote,
  children,
}: DocShellProps) {
  const pagePadding = PAGE_SIZES[size];
  const generatedLabel = formatGeneratedAt(generatedAt ?? new Date(), timeZone);
  return (
    <Document title={title} creator="Institute-ERP" producer="Institute-ERP">
      <Page size={size} style={[styles.page, pagePadding]}>
        {children}
        <View
          fixed
          style={[
            styles.footer,
            {
              left: pagePadding.paddingHorizontal,
              right: pagePadding.paddingHorizontal,
            },
          ]}
        >
          <Text>
            Generated {generatedLabel}
            {footerNote === undefined ? "" : ` — ${footerNote}`}
          </Text>
          <Text
            render={({ pageNumber, totalPages }) =>
              `Page ${pageNumber} of ${totalPages}`
            }
          />
        </View>
      </Page>
    </Document>
  );
}

// ---------------------------------------------------------------------------
// LetterHead
// ---------------------------------------------------------------------------

export interface LetterHeadProps {
  /** From `institute_settings` — passed as props, never fetched here. */
  instituteName: string;
  addressLine?: string;
  phone?: string;
}

/** Centered institute identity block with a rule underneath. */
export function LetterHead({
  instituteName,
  addressLine,
  phone,
}: LetterHeadProps) {
  const meta = [addressLine, phone].filter(
    (part): part is string => part !== undefined && part !== "",
  );
  return (
    <View style={styles.letterHead}>
      <Text style={styles.letterHeadName}>{instituteName}</Text>
      {meta.length > 0 ? (
        <Text style={styles.letterHeadMeta}>{meta.join("  ·  ")}</Text>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// KeyValueTable
// ---------------------------------------------------------------------------

export interface KeyValueTableProps {
  rows: ReadonlyArray<{ label: string; value: string }>;
}

/** Label/value pairs (student, receipt meta, voucher header fields). */
export function KeyValueTable({ rows }: KeyValueTableProps) {
  return (
    <View>
      {rows.map((row) => (
        <View key={row.label} style={styles.kvRow}>
          <Text style={styles.kvLabel}>{row.label}</Text>
          <Text style={styles.kvValue}>{row.value}</Text>
        </View>
      ))}
    </View>
  );
}

// ---------------------------------------------------------------------------
// LineItemsTable
// ---------------------------------------------------------------------------

export interface PdfLineItem {
  description: string;
  /** Display-only quantity. `amountPaisa` is ALWAYS the stored line amount — never recomputed as qty × rate here (ADR-7: derived amounts are stored at the point of derivation). */
  qty?: number;
  amountPaisa: Paisa;
}

export interface LineItemsTableProps {
  items: ReadonlyArray<PdfLineItem>;
  /** Show the qty column (expense vouchers). Defaults to false (fee items). */
  showQty?: boolean;
}

/** Numbered line items with right-aligned paisa-exact amounts. */
export function LineItemsTable({ items, showQty = false }: LineItemsTableProps) {
  return (
    <View style={styles.itemsTable}>
      <View style={styles.itemsHeader}>
        <Text style={styles.colIndex}>#</Text>
        <Text style={styles.colDescription}>Description</Text>
        {showQty ? <Text style={styles.colQty}>Qty</Text> : null}
        <Text style={styles.colAmount}>Amount</Text>
      </View>
      {items.map((item, index) => (
        <View key={`${index}-${item.description}`} style={styles.itemsRow} wrap={false}>
          <Text style={styles.colIndex}>{index + 1}</Text>
          <Text style={styles.colDescription}>{item.description}</Text>
          {showQty ? (
            <Text style={styles.colQty}>{item.qty ?? ""}</Text>
          ) : null}
          <Text style={styles.colAmount}>{formatPKR(item.amountPaisa)}</Text>
        </View>
      ))}
    </View>
  );
}

// ---------------------------------------------------------------------------
// TotalsBlock
// ---------------------------------------------------------------------------

export interface TotalsBlockProps {
  rows: ReadonlyArray<{
    label: string;
    amountPaisa: Paisa;
    /** Bold, ruled row — the "Net payable" / "Total" line. */
    emphasis?: boolean;
  }>;
}

/** Right-aligned totals column (gross / discount / fine / net). */
export function TotalsBlock({ rows }: TotalsBlockProps) {
  return (
    <View style={styles.totals} wrap={false}>
      {rows.map((row) => (
        <View
          key={row.label}
          style={
            row.emphasis === true
              ? [styles.totalsRow, styles.totalsEmphasis]
              : styles.totalsRow
          }
        >
          <Text>{row.label}</Text>
          <Text>{formatPKR(row.amountPaisa)}</Text>
        </View>
      ))}
    </View>
  );
}

// ---------------------------------------------------------------------------
// SignatureRow
// ---------------------------------------------------------------------------

export interface SignatureRowProps {
  /** e.g. `["Received by", "Guardian"]` or `["Prepared by", "Approved by", "Principal"]`. */
  labels: readonly string[];
}

/** Evenly spaced ruled signature lines. */
export function SignatureRow({ labels }: SignatureRowProps) {
  return (
    <View style={styles.signatureRow} wrap={false}>
      {labels.map((label) => (
        <Text key={label} style={styles.signatureCell}>
          {label}
        </Text>
      ))}
    </View>
  );
}

// ---------------------------------------------------------------------------
// MonoBadge
// ---------------------------------------------------------------------------

export interface MonoBadgeProps {
  /** Receipt / invoice / voucher number, e.g. `RCP-000123`. */
  children: string;
}

/** Boxed monospace business number (gapless ADR-3 numbers stand out). */
export function MonoBadge({ children }: MonoBadgeProps) {
  return <Text style={styles.monoBadge}>{children}</Text>;
}

// ---------------------------------------------------------------------------
// StatusStamp
// ---------------------------------------------------------------------------

export type StampStatus = "PAID" | "PARTIAL" | "PROVISIONAL" | "VOID";

const STAMP_COLORS: Record<StampStatus, string> = {
  PAID: "#15803d", // green-700
  PARTIAL: "#b45309", // amber-700
  PROVISIONAL: "#1d4ed8", // blue-700
  VOID: "#b91c1c", // red-700
};

export interface StatusStampProps {
  status: StampStatus;
}

/**
 * Diagonal watermark stamp. Absolutely positioned and `fixed`, so it repeats
 * on every page of a wrapping document — render it anywhere inside DocShell.
 */
export function StatusStamp({ status }: StatusStampProps) {
  const color = STAMP_COLORS[status];
  return (
    <View fixed style={styles.stampLayer}>
      <View style={[styles.stampBox, { borderColor: color }]}>
        <Text style={[styles.stampText, { color }]}>{status}</Text>
      </View>
    </View>
  );
}
