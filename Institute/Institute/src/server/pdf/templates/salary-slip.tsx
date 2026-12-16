import "server-only";

import { Text, View } from "@react-pdf/renderer";

import type { Paisa } from "@/lib/money";

import {
  DocShell,
  KeyValueTable,
  LetterHead,
  MonoBadge,
  SignatureRow,
  StatusStamp,
  TotalsBlock,
} from "@/server/pdf/components";
import type { PdfDocumentElement } from "@/server/pdf/render";

/**
 * Salary-slip template (08 §2.2) — rendered ON DEMAND by
 * `GET /api/v1/exports/salary-slips/{payslipId}` (03 §10.2; payslip-id
 * keying is the ruled contract). Only PAID slips render: the linked voucher
 * number is the cash-book cross-reference on the document.
 *
 * Pure presentation: the route reads `salary_payslips` + teacher +
 * `institute_settings` and passes plain values (money as bigint paisa,
 * ADR-7 — the kit's `formatPKR` does all formatting).
 */

export interface SalarySlipProps {
  instituteName: string;
  addressLine?: string;
  phone?: string;
  timeZone: string;
  teacherName: string;
  employeeNo: string | null;
  /** Human period label, e.g. `"July 2026"`. */
  periodLabel: string;
  grossPaisa: Paisa;
  allowancesPaisa: Paisa;
  deductionsPaisa: Paisa;
  netPaisa: Paisa;
  paidAt: Date;
  /** Linked expense voucher number (`VCH-…`, gapless ADR-3 book). */
  voucherNo: string | null;
  method: string;
}

function formatInstant(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-PK", {
    dateStyle: "medium",
    timeZone,
  }).format(instant);
}

export function SalarySlipDocument(props: SalarySlipProps): PdfDocumentElement {
  return (
    <DocShell
      title={`Salary slip — ${props.teacherName} — ${props.periodLabel}`}
      size="A5"
      timeZone={props.timeZone}
    >
      <StatusStamp status="PAID" />
      <LetterHead
        instituteName={props.instituteName}
        {...(props.addressLine === undefined
          ? {}
          : { addressLine: props.addressLine })}
        {...(props.phone === undefined ? {} : { phone: props.phone })}
      />
      <View style={{ marginBottom: 10, alignItems: "center" }}>
        <Text style={{ fontSize: 12, fontWeight: 700 }}>
          Salary Slip — {props.periodLabel}
        </Text>
      </View>
      <KeyValueTable
        rows={[
          { label: "Teacher", value: props.teacherName },
          { label: "Employee #", value: props.employeeNo ?? "—" },
          { label: "Period", value: props.periodLabel },
          {
            label: "Paid on",
            value: formatInstant(props.paidAt, props.timeZone),
          },
          { label: "Method", value: props.method },
        ]}
      />
      {props.voucherNo === null ? null : (
        <View style={{ marginTop: 6 }}>
          <MonoBadge>{props.voucherNo}</MonoBadge>
        </View>
      )}
      <TotalsBlock
        rows={[
          { label: "Gross salary", amountPaisa: props.grossPaisa },
          { label: "Allowances", amountPaisa: props.allowancesPaisa },
          { label: "Deductions", amountPaisa: -props.deductionsPaisa },
          { label: "Net paid", amountPaisa: props.netPaisa, emphasis: true },
        ]}
      />
      <SignatureRow labels={["Prepared by", "Received by"]} />
    </DocShell>
  );
}
