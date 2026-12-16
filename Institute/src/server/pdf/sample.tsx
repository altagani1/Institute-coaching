import "server-only";

import {
  DocShell,
  KeyValueTable,
  LetterHead,
  LineItemsTable,
  MonoBadge,
  SignatureRow,
  StatusStamp,
  TotalsBlock,
} from "./components";

/**
 * Kit smoke-test document — exercises every shared component on an A5 page.
 * Referenced by render.test.tsx and kept as the authoring reference for
 * template writers (this is the whole recipe):
 *
 *   const doc = <SampleDocument generatedAt={new Date()} />;
 *   return new Response(await renderPdfToStream(doc), {
 *     headers: pdfResponseHeaders("sample.pdf"),
 *   });
 *
 * Real templates live in `src/server/pdf/templates/` and take their data
 * (institute settings, receipt rows, paisa amounts) as props — never fetch.
 */
export function SampleDocument({ generatedAt }: { generatedAt?: Date }) {
  return (
    <DocShell
      title="Sample document — PDF kit"
      size="A5"
      generatedAt={generatedAt}
      footerNote="Computer-generated document"
    >
      <StatusStamp status="PAID" />
      <LetterHead
        instituteName="Falcon House Grammar School"
        addressLine="12-B Canal Road, Lahore"
        phone="+92 42 3571 0000"
      />
      <MonoBadge>RCP-000123</MonoBadge>
      <KeyValueTable
        rows={[
          { label: "Student", value: "Ayesha Khan (ADM-000042)" },
          { label: "Class", value: "Grade 7 — Section B" },
          { label: "Received on", value: "26 Jul 2026" },
        ]}
      />
      <LineItemsTable
        items={[
          {
            description: "Monthly tuition — July 2026",
            amountPaisa: 1_250_000n,
          },
          { description: "Exam fee — Mid-term", amountPaisa: 50_000n },
        ]}
      />
      <TotalsBlock
        rows={[
          { label: "Gross", amountPaisa: 1_300_000n },
          { label: "Discount", amountPaisa: -100_000n },
          { label: "Net paid", amountPaisa: 1_200_000n, emphasis: true },
        ]}
      />
      <SignatureRow labels={["Received by", "Guardian"]} />
    </DocShell>
  );
}
