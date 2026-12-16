import { describe, expect, it } from "vitest";

import type { TabularReport } from "@/server/exports/tabular";
import { renderPdfToBuffer } from "@/server/pdf/render";
import { TabularReportDocument } from "@/server/pdf/templates/tabular-report";

const report: TabularReport = {
  key: "defaulters-aging",
  title: "Defaulters (aging)",
  subtitle: "As of 27 Jul 2026 · 2 defaulter(s)",
  preamble: [{ label: "Filter", value: "All classes" }],
  footnote: "Live figures.",
  sections: [
    {
      columns: [
        { header: "Student", width: 24 },
        { header: "Due date", kind: "date" },
        { header: "Invoices", kind: "number" },
        { header: "Total due", kind: "money" },
      ],
      rows: [
        ["Ahmed Khan", "2026-06-10", 2, 550000n],
        ["عائشہ ملک", "2026-05-10", 3, 1275050n],
      ],
      totals: ["Total", null, 5, 1825050n],
    },
    {
      heading: "Second page section",
      pageBreak: true,
      columns: [{ header: "Note" }],
      rows: [["Report cards batch style: one section per page."]],
    },
  ],
};

describe("TabularReportDocument", () => {
  it("renders a multi-section report to a valid PDF", async () => {
    const buffer = await renderPdfToBuffer(
      TabularReportDocument({
        report,
        institute: { name: "Alfalah Academy", timezone: "Asia/Karachi" },
        generatedAt: new Date("2026-07-27T09:00:00+05:00"),
      }),
    );
    expect(buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(buffer.length).toBeGreaterThan(2000);
  });

  it("renders an empty report (zero rows) without throwing", async () => {
    const empty: TabularReport = {
      key: "students-roster",
      title: "Student roster",
      sections: [{ columns: [{ header: "Student" }], rows: [] }],
    };
    const buffer = await renderPdfToBuffer(
      TabularReportDocument({
        report: empty,
        institute: { name: "Alfalah Academy" },
        generatedAt: new Date("2026-07-27T09:00:00+05:00"),
      }),
    );
    expect(buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });
});
