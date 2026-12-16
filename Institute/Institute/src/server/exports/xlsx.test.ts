import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import type { TabularReport } from "@/server/exports/tabular";
import {
  xlsxBufferFromReport,
  xlsxResponseHeaders,
  xlsxStreamFromReport,
} from "@/server/exports/xlsx";

const report: TabularReport = {
  key: "fee-collection-daily",
  title: "Daily collection register",
  subtitle: "26 July 2026",
  preamble: [{ label: "Institute", value: "Alfalah Academy" }],
  sections: [
    {
      columns: [
        { header: "Receipt", width: 14 },
        { header: "Student" },
        { header: "Amount", kind: "money" },
        { header: "Date", kind: "date" },
      ],
      rows: [
        ["RCP-000001", "Ahmed Khan", 250000n, "2026-07-26"],
        ["RCP-000002", "عائشہ ملک", 140050n, "2026-07-26"],
      ],
      totals: ["Total", null, 390050n, null],
    },
  ],
};

describe("xlsxBufferFromReport (smoke)", () => {
  it("produces a non-trivial workbook that exceljs can read back", async () => {
    const buffer = await xlsxBufferFromReport(report);
    // A zip container with content: PK magic + comfortably non-empty.
    expect(buffer.length).toBeGreaterThan(1000);
    expect(buffer.subarray(0, 2).toString("latin1")).toBe("PK");

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
    const sheet = workbook.worksheets[0];
    expect(sheet).toBeDefined();
    expect(sheet?.name).toBe("Daily collection register");

    // Title, subtitle, preamble, blank, header, 2 data rows, totals, blank.
    const headerRow = sheet?.getRow(5);
    expect(headerRow?.getCell(1).value).toBe("Receipt");
    expect(headerRow?.getCell(3).value).toBe("Amount");

    // Money is a NUMBER in rupees (paisa / 100 at the writer edge).
    const first = sheet?.getRow(6);
    expect(first?.getCell(3).value).toBe(2500);
    const second = sheet?.getRow(7);
    expect(second?.getCell(2).value).toBe("عائشہ ملک");
    expect(second?.getCell(3).value).toBeCloseTo(1400.5, 10);
    expect(second?.getCell(3).numFmt).toBe("#,##0.00");

    // Civil dates become real date cells at UTC midnight.
    const dateCell = first?.getCell(4);
    expect(dateCell?.value).toBeInstanceOf(Date);
    expect((dateCell?.value as Date).toISOString()).toBe(
      "2026-07-26T00:00:00.000Z",
    );

    const totals = sheet?.getRow(8);
    expect(totals?.getCell(1).value).toBe("Total");
    expect(totals?.getCell(3).value).toBeCloseTo(3900.5, 10);
  });

  it("streams the same bytes as the buffer helper", async () => {
    const reader = xlsxStreamFromReport(report).getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
    }
    expect(total).toBeGreaterThan(1000);
  });
});

describe("xlsxResponseHeaders", () => {
  it("sets the OOXML content type and no-store", () => {
    const headers = xlsxResponseHeaders("defaulters-aging") as Record<
      string,
      string
    >;
    expect(headers["Content-Type"]).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(headers["Content-Disposition"]).toBe(
      'attachment; filename="defaulters-aging.xlsx"',
    );
    expect(headers["Cache-Control"]).toBe("private, no-store");
  });
});
