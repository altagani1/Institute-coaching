import { toCivilDate, type CivilDate } from "@/lib/dates";
import type { Paisa } from "@/lib/money";
import type { TenantContext } from "@/server/db/tenant";
import type { ReportCell, TabularReport } from "@/server/exports/tabular";
import {
  assertRange,
  civilLabel,
  civilToDbDate,
  dbDateToCivil,
  groupLabel,
  monthLabel,
  monthStartCivil,
  monthWindow,
  notFound,
  widenedInstantRange,
  withReportRead,
  type MonthKey,
} from "@/server/services/reports/shared";

/**
 * Fee report resolvers (08 §7.2 `fee-collection-daily` /
 * `fee-collection-monthly` / `fee-outstanding` / `defaulters-aging` /
 * `student-ledger`). Money rules are the module's binding formulas (08 §1.6,
 * dues-core): outstanding = Σ max(net − paid, 0) over non-cancelled
 * invoices; held/voided payments are never income. Instant→day conversions
 * go through the institute timezone (ADR-8).
 */

async function instituteTimezone(ctx: TenantContext): Promise<string> {
  return withReportRead(ctx, async (tx) => {
    const settings = await tx.instituteSettings.findFirst({
      select: { timezone: true },
    });
    return settings?.timezone ?? "Asia/Karachi";
  });
}

/* -------------------------------------------------------------------------- *
 * fee-collection-daily
 * -------------------------------------------------------------------------- */

export interface CollectionDailyParams {
  date: CivilDate;
  collectedBy?: string | undefined;
}

export async function resolveFeeCollectionDaily(
  ctx: TenantContext,
  params: CollectionDailyParams,
): Promise<TabularReport> {
  const timezone = await instituteTimezone(ctx);
  return withReportRead(ctx, async (tx) => {
    const payments = await tx.feePayment.findMany({
      where: {
        status: "confirmed",
        collectedAt: widenedInstantRange(params.date, params.date),
        ...(params.collectedBy !== undefined
          ? { createdBy: params.collectedBy }
          : {}),
      },
      select: {
        receiptNo: true,
        provisionalReceiptNo: true,
        amountPaisa: true,
        method: true,
        collectedAt: true,
        student: {
          select: {
            fullName: true,
            admissionNo: true,
            enrollments: {
              where: { status: "active", deletedAt: null },
              take: 1,
              select: {
                class: { select: { name: true } },
                section: { select: { name: true } },
              },
            },
          },
        },
      },
      orderBy: { collectedAt: "asc" },
    });

    const onDay = payments.filter(
      (payment) => toCivilDate(payment.collectedAt, timezone) === params.date,
    );

    let total = 0n;
    const byMethod = new Map<string, Paisa>();
    const rows: ReportCell[][] = onDay.map((payment) => {
      total += payment.amountPaisa;
      byMethod.set(
        payment.method,
        (byMethod.get(payment.method) ?? 0n) + payment.amountPaisa,
      );
      const enrollment = payment.student.enrollments[0];
      return [
        payment.receiptNo ?? payment.provisionalReceiptNo ?? "—",
        payment.student.admissionNo ?? "—",
        payment.student.fullName,
        enrollment === undefined
          ? ""
          : groupLabel(enrollment.class.name, enrollment.section.name),
        payment.method,
        payment.amountPaisa,
      ];
    });

    return {
      key: "fee-collection-daily",
      title: "Daily collection register",
      subtitle: `${civilLabel(params.date)} · ${onDay.length} receipt(s)`,
      preamble: [...byMethod.entries()].map(([method, amount]) => ({
        label: method,
        value: formatMoneyLabel(amount),
      })),
      sections: [
        {
          columns: [
            { header: "Receipt", width: 14 },
            { header: "Adm. No", width: 12 },
            { header: "Student", width: 26 },
            { header: "Class", width: 12 },
            { header: "Method", width: 12 },
            { header: "Amount", kind: "money" },
          ],
          rows,
          totals: ["Total", null, null, null, null, total],
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * fee-collection-monthly (strategy S/L: snapshot for closed months)
 * -------------------------------------------------------------------------- */

export interface CollectionMonthlyParams {
  month: MonthKey;
}

export async function resolveFeeCollectionMonthly(
  ctx: TenantContext,
  params: CollectionMonthlyParams,
): Promise<TabularReport> {
  const window = monthWindow(params.month);
  const timezone = await instituteTimezone(ctx);

  return withReportRead(ctx, async (tx) => {
    const periodStart = civilToDbDate(monthStartCivil(params.month));
    const snapshot = await tx.monthlyFinanceSummary.findFirst({
      where: { period: periodStart },
      select: {
        feesBilledPaisa: true,
        feesCollectedPaisa: true,
        feesOutstandingPaisa: true,
      },
    });

    let billed: Paisa;
    let collected: Paisa;
    let outstanding: Paisa;
    let basis: string;

    const payments = await tx.feePayment.findMany({
      where: {
        status: "confirmed",
        collectedAt: widenedInstantRange(window.start, window.end),
      },
      select: { amountPaisa: true, collectedAt: true },
    });
    const daily = new Map<CivilDate, { count: number; amount: Paisa }>();
    let liveCollected = 0n;
    let liveCount = 0;
    for (const payment of payments) {
      const day = toCivilDate(payment.collectedAt, timezone);
      if (day < window.start || day > window.end) continue;
      liveCollected += payment.amountPaisa;
      liveCount += 1;
      const entry = daily.get(day) ?? { count: 0, amount: 0n };
      entry.count += 1;
      entry.amount += payment.amountPaisa;
      daily.set(day, entry);
    }

    if (snapshot !== null) {
      billed = snapshot.feesBilledPaisa;
      collected = snapshot.feesCollectedPaisa;
      outstanding = snapshot.feesOutstandingPaisa;
      basis = "Closed month — monthly_finance_summaries snapshot (08 §2.2).";
    } else {
      const invoices = await tx.feeInvoice.findMany({
        where: { period: periodStart, status: { not: "cancelled" } },
        select: { netPaisa: true, paidPaisa: true },
      });
      billed = invoices.reduce((sum, invoice) => sum + invoice.netPaisa, 0n);
      outstanding = invoices.reduce((sum, invoice) => {
        const remainder = invoice.netPaisa - invoice.paidPaisa;
        return sum + (remainder > 0n ? remainder : 0n);
      }, 0n);
      collected = liveCollected;
      basis = "Open month — live figures (provisional until monthly close).";
    }

    const dailyRows = [...daily.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, entry]): ReportCell[] => [day, entry.count, entry.amount]);

    return {
      key: "fee-collection-monthly",
      title: "Monthly fee collection report",
      subtitle: monthLabel(params.month),
      preamble: [
        { label: "Billed (dues issued)", value: formatMoneyLabel(billed) },
        { label: "Collected", value: formatMoneyLabel(collected) },
        { label: "Outstanding", value: formatMoneyLabel(outstanding) },
      ],
      footnote: basis,
      sections: [
        {
          heading: "Collections by day",
          columns: [
            { header: "Date", kind: "date" },
            { header: "Receipts", kind: "number" },
            { header: "Collected", kind: "money" },
          ],
          rows: dailyRows,
          totals: ["Total", liveCount, liveCollected],
        },
      ],
    };
  });
}

function formatMoneyLabel(paisa: Paisa): string {
  const negative = paisa < 0n;
  const abs = negative ? -paisa : paisa;
  return `${negative ? "-" : ""}Rs ${(abs / 100n).toLocaleString("en-PK")}.${(
    abs % 100n
  )
    .toString()
    .padStart(2, "0")}`;
}

/* -------------------------------------------------------------------------- *
 * fee-outstanding
 * -------------------------------------------------------------------------- */

export interface FeeOutstandingParams {
  classId?: string | undefined;
}

export async function resolveFeeOutstanding(
  ctx: TenantContext,
  params: FeeOutstandingParams,
): Promise<TabularReport> {
  return withReportRead(ctx, async (tx) => {
    const invoices = await tx.feeInvoice.findMany({
      where: {
        status: { in: ["issued", "partially_paid"] },
        ...(params.classId !== undefined
          ? { enrollment: { classId: params.classId } }
          : {}),
      },
      select: {
        invoiceNo: true,
        period: true,
        dueDate: true,
        netPaisa: true,
        paidPaisa: true,
        student: { select: { fullName: true, admissionNo: true } },
        enrollment: {
          select: {
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
      orderBy: [{ dueDate: "asc" }, { invoiceNo: "asc" }],
    });

    let net = 0n;
    let paid = 0n;
    let balance = 0n;
    const rows: ReportCell[][] = [];
    for (const invoice of invoices) {
      const remainder = invoice.netPaisa - invoice.paidPaisa;
      if (remainder <= 0n) continue;
      net += invoice.netPaisa;
      paid += invoice.paidPaisa;
      balance += remainder;
      rows.push([
        invoice.invoiceNo,
        invoice.period === null
          ? "ad-hoc"
          : monthLabel(dbDateToCivil(invoice.period).slice(0, 7)),
        dbDateToCivil(invoice.dueDate),
        invoice.student.admissionNo ?? "—",
        invoice.student.fullName,
        groupLabel(
          invoice.enrollment.class.name,
          invoice.enrollment.section.name,
        ),
        invoice.netPaisa,
        invoice.paidPaisa,
        remainder,
      ]);
    }

    return {
      key: "fee-outstanding",
      title: "Pending fees",
      subtitle: `${rows.length} unsettled invoice(s)`,
      sections: [
        {
          columns: [
            { header: "Invoice", width: 14 },
            { header: "Period", width: 14 },
            { header: "Due date", kind: "date" },
            { header: "Adm. No", width: 12 },
            { header: "Student", width: 24 },
            { header: "Class", width: 12 },
            { header: "Net", kind: "money" },
            { header: "Paid", kind: "money" },
            { header: "Balance", kind: "money" },
          ],
          rows,
          totals: ["Total", null, null, null, null, null, net, paid, balance],
        },
      ],
    };
  });
}

/* -------------------------------------------------------------------------- *
 * defaulters-aging (first-class screen + export share this loader)
 * -------------------------------------------------------------------------- */

export interface DefaulterRow {
  studentId: string;
  admissionNo: string;
  studentName: string;
  group: string;
  invoiceCount: number;
  /** Aging buckets by days overdue as of `asOf` (paisa). */
  bucket30Paisa: Paisa;
  bucket60Paisa: Paisa;
  bucket90Paisa: Paisa;
  bucket90PlusPaisa: Paisa;
  totalDuePaisa: Paisa;
  oldestDueDate: CivilDate | null;
  lastFollowUp: string | null;
}

export interface DefaultersParams {
  classId?: string | undefined;
}

/** Aging derivation shared by the export and `/reports/defaulters`. */
export async function loadDefaulters(
  ctx: TenantContext,
  params: DefaultersParams,
  asOf: CivilDate,
): Promise<DefaulterRow[]> {
  return withReportRead(ctx, async (tx) => {
    const invoices = await tx.feeInvoice.findMany({
      where: {
        status: { in: ["issued", "partially_paid"] },
        dueDate: { lt: civilToDbDate(asOf) },
        ...(params.classId !== undefined
          ? { enrollment: { classId: params.classId } }
          : {}),
      },
      select: {
        studentId: true,
        dueDate: true,
        netPaisa: true,
        paidPaisa: true,
        student: { select: { fullName: true, admissionNo: true } },
        enrollment: {
          select: {
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
    });

    const asOfMs = civilToDbDate(asOf).getTime();
    const byStudent = new Map<string, DefaulterRow>();
    for (const invoice of invoices) {
      const remainder = invoice.netPaisa - invoice.paidPaisa;
      if (remainder <= 0n) continue;

      let row = byStudent.get(invoice.studentId);
      if (row === undefined) {
        row = {
          studentId: invoice.studentId,
          admissionNo: invoice.student.admissionNo ?? "—",
          studentName: invoice.student.fullName,
          group: groupLabel(
            invoice.enrollment.class.name,
            invoice.enrollment.section.name,
          ),
          invoiceCount: 0,
          bucket30Paisa: 0n,
          bucket60Paisa: 0n,
          bucket90Paisa: 0n,
          bucket90PlusPaisa: 0n,
          totalDuePaisa: 0n,
          oldestDueDate: null,
          lastFollowUp: null,
        };
        byStudent.set(invoice.studentId, row);
      }

      const due = dbDateToCivil(invoice.dueDate);
      const daysOverdue = Math.floor(
        (asOfMs - invoice.dueDate.getTime()) / 86_400_000,
      );
      row.invoiceCount += 1;
      row.totalDuePaisa += remainder;
      if (row.oldestDueDate === null || due < row.oldestDueDate) {
        row.oldestDueDate = due;
      }
      if (daysOverdue <= 30) row.bucket30Paisa += remainder;
      else if (daysOverdue <= 60) row.bucket60Paisa += remainder;
      else if (daysOverdue <= 90) row.bucket90Paisa += remainder;
      else row.bucket90PlusPaisa += remainder;
    }

    if (byStudent.size > 0) {
      const followUps = await tx.feeFollowUp.findMany({
        where: { studentId: { in: [...byStudent.keys()] } },
        select: { studentId: true, note: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      });
      for (const followUp of followUps) {
        const row = byStudent.get(followUp.studentId);
        if (row !== undefined && row.lastFollowUp === null) {
          row.lastFollowUp = followUp.note;
        }
      }
    }

    return [...byStudent.values()].sort((a, b) =>
      a.totalDuePaisa === b.totalDuePaisa
        ? a.studentName.localeCompare(b.studentName)
        : a.totalDuePaisa > b.totalDuePaisa
          ? -1
          : 1,
    );
  });
}

export async function resolveDefaultersAging(
  ctx: TenantContext,
  params: DefaultersParams,
  asOf: CivilDate,
): Promise<TabularReport> {
  const defaulters = await loadDefaulters(ctx, params, asOf);

  const totals = defaulters.reduce(
    (sum, row) => ({
      b30: sum.b30 + row.bucket30Paisa,
      b60: sum.b60 + row.bucket60Paisa,
      b90: sum.b90 + row.bucket90Paisa,
      b90p: sum.b90p + row.bucket90PlusPaisa,
      total: sum.total + row.totalDuePaisa,
    }),
    { b30: 0n, b60: 0n, b90: 0n, b90p: 0n, total: 0n },
  );

  return {
    key: "defaulters-aging",
    title: "Defaulters (aging)",
    subtitle: `As of ${civilLabel(asOf)} · ${defaulters.length} defaulter(s)`,
    sections: [
      {
        columns: [
          { header: "Adm. No", width: 12 },
          { header: "Student", width: 24 },
          { header: "Class", width: 12 },
          { header: "Invoices", kind: "number" },
          { header: "1–30 days", kind: "money" },
          { header: "31–60 days", kind: "money" },
          { header: "61–90 days", kind: "money" },
          { header: "90+ days", kind: "money" },
          { header: "Total due", kind: "money" },
          { header: "Last follow-up", width: 26 },
        ],
        rows: defaulters.map((row) => [
          row.admissionNo,
          row.studentName,
          row.group,
          row.invoiceCount,
          row.bucket30Paisa,
          row.bucket60Paisa,
          row.bucket90Paisa,
          row.bucket90PlusPaisa,
          row.totalDuePaisa,
          row.lastFollowUp ?? "",
        ]),
        totals: [
          "Total",
          null,
          null,
          null,
          totals.b30,
          totals.b60,
          totals.b90,
          totals.b90p,
          totals.total,
          null,
        ],
      },
    ],
  };
}

/* -------------------------------------------------------------------------- *
 * student-ledger (08 §1.8 union: invoices debit, payments credit)
 * -------------------------------------------------------------------------- */

export interface StudentLedgerParams {
  studentId: string;
  from?: CivilDate | undefined;
  to?: CivilDate | undefined;
}

export async function resolveStudentLedger(
  ctx: TenantContext,
  params: StudentLedgerParams,
): Promise<TabularReport> {
  if (params.from !== undefined && params.to !== undefined) {
    assertRange(params.from, params.to);
  }
  const timezone = await instituteTimezone(ctx);

  return withReportRead(ctx, async (tx) => {
    const student = await tx.student.findFirst({
      where: { id: params.studentId },
      select: { fullName: true, admissionNo: true },
    });
    if (student === null) throw notFound("Student not found.");

    const [invoices, payments] = await Promise.all([
      tx.feeInvoice.findMany({
        where: { studentId: params.studentId, status: { not: "cancelled" } },
        select: {
          invoiceNo: true,
          period: true,
          dueDate: true,
          netPaisa: true,
        },
      }),
      tx.feePayment.findMany({
        where: { studentId: params.studentId, status: "confirmed" },
        select: {
          receiptNo: true,
          provisionalReceiptNo: true,
          amountPaisa: true,
          method: true,
          collectedAt: true,
        },
      }),
    ]);

    interface LedgerLine {
      date: CivilDate;
      ref: string;
      description: string;
      debit: Paisa | null;
      credit: Paisa | null;
    }
    const lines: LedgerLine[] = [
      ...invoices.map((invoice): LedgerLine => ({
        date: dbDateToCivil(invoice.dueDate),
        ref: invoice.invoiceNo,
        description:
          invoice.period === null
            ? "Invoice (ad-hoc)"
            : `Invoice — ${monthLabel(dbDateToCivil(invoice.period).slice(0, 7))}`,
        debit: invoice.netPaisa,
        credit: null,
      })),
      ...payments.map((payment): LedgerLine => ({
        date: toCivilDate(payment.collectedAt, timezone),
        ref: payment.receiptNo ?? payment.provisionalReceiptNo ?? "—",
        description: `Payment (${payment.method})`,
        debit: null,
        credit: payment.amountPaisa,
      })),
    ].sort(
      (a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref),
    );

    // Running balance accumulates over the FULL history (an opening balance
    // carries into the range); totals sum only the displayed lines.
    let running = 0n;
    let debitTotal = 0n;
    let creditTotal = 0n;
    let lastShownBalance = 0n;
    const rows: ReportCell[][] = [];
    for (const line of lines) {
      running += (line.debit ?? 0n) - (line.credit ?? 0n);
      const inRange =
        (params.from === undefined || line.date >= params.from) &&
        (params.to === undefined || line.date <= params.to);
      if (!inRange) continue;
      debitTotal += line.debit ?? 0n;
      creditTotal += line.credit ?? 0n;
      lastShownBalance = running;
      rows.push([
        line.date,
        line.ref,
        line.description,
        line.debit,
        line.credit,
        running,
      ]);
    }

    return {
      key: "student-ledger",
      title: `Student ledger — ${student.fullName}`,
      preamble: [
        { label: "Admission no", value: student.admissionNo ?? "—" },
        {
          label: "Range",
          value:
            params.from === undefined && params.to === undefined
              ? "Full history"
              : `${params.from ?? "…"} – ${params.to ?? "…"}`,
        },
        { label: "Closing balance", value: formatMoneyLabel(running) },
      ],
      footnote:
        "Debits are issued invoices (net); credits are confirmed payments. Balance is the running receivable.",
      sections: [
        {
          columns: [
            { header: "Date", kind: "date" },
            { header: "Ref", width: 14 },
            { header: "Description", width: 26 },
            { header: "Debit", kind: "money" },
            { header: "Credit", kind: "money" },
            { header: "Balance", kind: "money" },
          ],
          rows,
          totals: [
            "Total (shown)",
            null,
            null,
            debitTotal,
            creditTotal,
            lastShownBalance,
          ],
        },
      ],
    };
  });
}
