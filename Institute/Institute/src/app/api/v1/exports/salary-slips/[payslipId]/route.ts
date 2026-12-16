import { z } from "zod";

import { tenantContextFromSession } from "@/server/dal/context";
import { createRoute } from "@/server/http/create-route";
import { pdfResponseHeaders, renderPdfToStream } from "@/server/pdf/render";
import { SalarySlipDocument } from "@/server/pdf/templates/salary-slip";
import { loadSalarySlipData } from "@/server/services/expenses/payroll.service";

/**
 * `GET /api/v1/exports/salary-slips/{payslipId}` (03 §10.2 portal/exports
 * catalog): the on-demand payslip PDF, keyed by PAYSLIP id (the ruled
 * contract — a draft payslip exists before any voucher). Route gate is
 * `teachers:read`; the service applies the real data scope (admin or owning
 * teacher; only PAID slips render — 08 §2.2).
 */
export const GET = createRoute({
  auth: "session",
  permission: "teachers:read",
  rateLimit: "exports",
  handler: async ({ session, params, requestId }) => {
    const payslipId = z.uuid().parse(params["payslipId"]);
    const ctx = tenantContextFromSession(session, requestId);
    const data = await loadSalarySlipData(ctx, payslipId);

    const doc = SalarySlipDocument({
      instituteName: data.instituteName,
      timeZone: data.timeZone,
      teacherName: data.teacherName,
      employeeNo: data.employeeNo,
      periodLabel: data.periodLabel,
      grossPaisa: data.grossPaisa,
      allowancesPaisa: data.allowancesPaisa,
      deductionsPaisa: data.deductionsPaisa,
      netPaisa: data.netPaisa,
      paidAt: data.paidAt,
      voucherNo: data.voucherNo,
      method: data.methodLabel,
    });

    const filename = `payslip-${data.teacherName.replace(/\s+/g, "-")}-${data.periodLabel.replace(/\s+/g, "-")}`;
    return new Response(await renderPdfToStream(doc), {
      headers: pdfResponseHeaders(filename),
    });
  },
});
