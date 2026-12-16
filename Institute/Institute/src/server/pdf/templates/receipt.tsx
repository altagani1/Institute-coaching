import "server-only";

import { StyleSheet, Text, View } from "@react-pdf/renderer";

import {
  formatReceiptInstant,
  isProvisionalReceipt,
  receiptAmountInWords,
  receiptBodyLines,
  receiptDisplayNo,
  type ReceiptData,
} from "@/features/fees/schemas/receipt";
import { formatPKR } from "@/lib/money";

import {
  DocShell,
  KeyValueTable,
  LetterHead,
  LineItemsTable,
  MonoBadge,
  SignatureRow,
  StatusStamp,
  TotalsBlock,
} from "../components";

import type { PdfDocumentElement } from "../render";

/**
 * A5 fee receipt (08 §1.7): letterhead, gapless receipt number (or the
 * PROVISIONAL watermark + provisional number while unsynced/held), student
 * identity, allocation lines per invoice, amount in words
 * (`src/lib/money-words.ts`), balance after, cashier — rendered from the
 * SAME {@link ReceiptData} model as the print-CSS counter slip
 * (`features/fees/components/receipt-layout.tsx`, 08 §0.3). Voided payments
 * reprint with the diagonal VOIDED stamp + reason (08 §1.12) — the receipt
 * number is retained, the book stays gapless.
 */

const styles = StyleSheet.create({
  numberRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 8,
  },
  title: { fontSize: 11, fontWeight: 700, textTransform: "uppercase" },
  // NOTE: no italic — the engine registers Inter 400/700 upright only.
  words: { marginTop: 8, fontSize: 8.5, color: "#374151" },
  voidReason: { marginTop: 6, fontSize: 8.5, color: "#b91c1c" },
  aliasNote: { fontSize: 7.5, color: "#6b7280", marginTop: 2 },
});

export function ReceiptDocument({
  data,
  generatedAt,
}: {
  data: ReceiptData;
  /** Reproducible-output seam for tests; defaults to render time. */
  generatedAt?: Date;
}): PdfDocumentElement {
  const provisional = isProvisionalReceipt(data);
  const displayNo = receiptDisplayNo(data);

  const meta: { label: string; value: string }[] = [
    { label: "Date", value: formatReceiptInstant(data.collectedAt, data.timezone) },
    { label: "Student", value: data.studentName },
  ];
  if (data.admissionNo !== undefined) {
    meta.push({ label: "Admission no", value: data.admissionNo });
  }
  if (data.classLabel !== undefined) {
    meta.push({ label: "Class", value: data.classLabel });
  }
  meta.push({ label: "Method", value: data.method.replace(/_/g, " ") });
  if (data.cashierName !== undefined) {
    meta.push({ label: "Cashier", value: data.cashierName });
  }

  const footerParts = [
    provisional
      ? "Provisional receipt — official number issues on sync."
      : undefined,
    data.balanceAsOfLastSync === true ? "Balance as of last sync." : undefined,
    data.receiptFooter,
  ].filter((part): part is string => part !== undefined && part !== "");

  return (
    <DocShell
      title={`Receipt ${displayNo}`}
      size="A5"
      timeZone={data.timezone}
      {...(generatedAt === undefined ? {} : { generatedAt })}
      {...(footerParts.length === 0
        ? {}
        : { footerNote: footerParts.join(" ") })}
    >
      {data.status === "voided" ? (
        <StatusStamp status="VOID" />
      ) : provisional ? (
        <StatusStamp status="PROVISIONAL" />
      ) : null}

      <LetterHead instituteName={data.instituteName} />

      <View style={styles.numberRow}>
        <View>
          <Text style={styles.title}>Fee receipt</Text>
          {data.receiptNo !== undefined && data.provisionalNo !== undefined ? (
            <Text style={styles.aliasNote}>
              Provisional alias: {data.provisionalNo}
            </Text>
          ) : null}
        </View>
        <MonoBadge>{displayNo}</MonoBadge>
      </View>

      <KeyValueTable rows={meta} />

      <LineItemsTable
        items={receiptBodyLines(data).map((line) => ({
          description: line.label,
          amountPaisa: line.amountPaisa,
        }))}
      />

      <TotalsBlock
        rows={[
          {
            label: "Amount received",
            amountPaisa: data.amountPaisa,
            emphasis: true,
          },
          ...(data.balanceAfterPaisa === undefined
            ? []
            : [
                {
                  label: "Outstanding after payment",
                  amountPaisa: data.balanceAfterPaisa,
                },
              ]),
        ]}
      />

      <Text style={styles.words}>
        Amount in words: {receiptAmountInWords(data)}
      </Text>
      {data.voidReason === undefined ? null : (
        <Text style={styles.voidReason}>
          VOIDED — {data.voidReason} {formatPKR(data.amountPaisa)} reversed.
        </Text>
      )}

      <SignatureRow labels={["Received by", "Guardian"]} />
    </DocShell>
  );
}
