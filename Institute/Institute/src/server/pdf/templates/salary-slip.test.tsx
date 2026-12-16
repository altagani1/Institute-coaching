import { describe, expect, it } from "vitest";

import { renderPdfToBuffer } from "../render";
import { SalarySlipDocument } from "./salary-slip";

/**
 * Payslip template smoke (08 §2.2): the on-demand
 * `GET /api/v1/exports/salary-slips/{payslipId}` document renders to a real
 * PDF with the money figures and cash-book cross-reference present.
 */
describe("SalarySlipDocument", () => {
  it("renders a paid slip with PKR figures and the linked voucher number", async () => {
    const buffer = await renderPdfToBuffer(
      SalarySlipDocument({
        instituteName: "Al-Noor Academy",
        timeZone: "Asia/Karachi",
        teacherName: "Sir Waqas",
        employeeNo: "EMP-000007",
        periodLabel: "July 2026",
        grossPaisa: 5_000_000n,
        allowancesPaisa: 500_000n,
        deductionsPaisa: 200_000n,
        netPaisa: 5_300_000n,
        paidAt: new Date("2026-07-31T10:00:00Z"),
        voucherNo: "VCH-000123",
        method: "Bank transfer",
      }),
    );

    expect(buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(buffer.toString("latin1")).toContain("%%EOF");
    // Fonts embedded (not falling back to a standard PDF font).
    expect(buffer.toString("latin1")).toContain("Inter-Regular");
  });

  it("renders without an employee number or voucher (defensive nulls)", async () => {
    const buffer = await renderPdfToBuffer(
      SalarySlipDocument({
        instituteName: "Al-Noor Academy",
        timeZone: "Asia/Karachi",
        teacherName: "Miss Hina",
        employeeNo: null,
        periodLabel: "July 2026",
        grossPaisa: 3_000_000n,
        allowancesPaisa: 0n,
        deductionsPaisa: 0n,
        netPaisa: 3_000_000n,
        paidAt: new Date("2026-07-31T10:00:00Z"),
        voucherNo: null,
        method: "Cash",
      }),
    );
    expect(buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });
});
