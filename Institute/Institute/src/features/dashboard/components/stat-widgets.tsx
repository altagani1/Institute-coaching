"use client";

import {
  BanknoteIcon,
  ClockAlertIcon,
  ReceiptTextIcon,
  UserCheckIcon,
  UsersIcon,
} from "lucide-react";

import { formatPKR } from "@/lib/money";
import { useMirrorValue, useWidgetMode } from "@/features/dashboard/hooks";
import {
  computeMonthlyCollection,
  computeMonthlyExpenses,
  computePendingFees,
  computeStudentCount,
  computeTeacherCount,
} from "@/features/dashboard/mirror-compute";
import type {
  CountStat,
  MoneyStat,
  MonthKey,
  PendingFeesStat,
  TeacherGroupRef,
} from "@/features/dashboard/types";
import {
  AsOfBadge,
  MoMDelta,
  StatValue,
  WidgetFrame,
  WidgetSkeleton,
} from "@/features/dashboard/components/widget-frame";

/**
 * Stat-card widget boundaries (07 §6.2): hydrate with the `'use cache'`
 * server value; offline, recompute the SAME number from the Dexie mirror and
 * wear the "as of last sync" badge. Financial cards NEVER count held or
 * voided payments (07 §6.5) — both compute paths enforce it.
 */

const money = (paisa: number): string => formatPKR(BigInt(paisa));

/* ---------------------------------- #1 ----------------------------------- */

export function StudentsWidget({
  server,
  groups,
}: {
  /** Absent in the offline shell (05 §1.4) — the mirror recompute stands alone. */
  server?: CountStat;
  /** Teacher own-scope triples; null = institute-wide (admin/receptionist). */
  groups: TeacherGroupRef[] | null;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) =>
      computeStudentCount(
        await db.enrollments.toArray(),
        await db.batches.toArray(),
        groups ?? undefined,
      ),
    [
      groups === null
        ? ""
        : groups.map((g) => `${g.classId}|${g.sectionId}|${g.batchId}`).join(","),
    ],
  );
  const stat = mirror ? (local ?? server) : (server ?? local);
  if (stat === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title={groups === null ? "Total students" : "My students"}
      icon={UsersIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/students"
      footerLabel="View students"
    >
      <StatValue
        value={String(stat.value)}
        caption={
          groups === null ? "active enrollments" : "across your sections"
        }
      />
    </WidgetFrame>
  );
}

/* ---------------------------------- #2 ----------------------------------- */

export function TeachersWidget({ server }: { server?: CountStat }) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) => computeTeacherCount(await db.teachers.toArray()),
    [],
  );
  const stat = mirror ? (local ?? server) : (server ?? local);
  if (stat === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Active teachers"
      icon={UserCheckIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/teachers"
      footerLabel="View teachers"
    >
      <StatValue value={String(stat.value)} caption="on active duty" />
    </WidgetFrame>
  );
}

/* ---------------------------------- #3 ----------------------------------- */

export function MonthlyCollectionWidget({
  server,
  monthKey,
  prevMonthKey,
  timezone,
}: {
  server?: MoneyStat;
  monthKey: MonthKey;
  prevMonthKey: MonthKey;
  timezone: string;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db): Promise<MoneyStat> => {
      const payments = await db.fee_payments.toArray();
      return {
        paisa: computeMonthlyCollection(payments, monthKey, timezone),
        previousPaisa: computeMonthlyCollection(payments, prevMonthKey, timezone),
      };
    },
    [monthKey, prevMonthKey, timezone],
  );
  const stat = mirror ? (local ?? server) : (server ?? local);
  if (stat === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Monthly collection"
      icon={BanknoteIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/fees"
      footerLabel="Collect fees"
    >
      <StatValue
        value={money(stat.paisa)}
        caption={<MoMDelta current={stat.paisa} previous={stat.previousPaisa} />}
      />
    </WidgetFrame>
  );
}

/* ---------------------------------- #4 ----------------------------------- */

export function MonthlyExpensesWidget({
  server,
  monthKey,
  prevMonthKey,
}: {
  server?: MoneyStat;
  monthKey: MonthKey;
  prevMonthKey: MonthKey;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db): Promise<MoneyStat> => {
      const vouchers = await db.expense_vouchers.toArray();
      return {
        paisa: computeMonthlyExpenses(vouchers, monthKey),
        previousPaisa: computeMonthlyExpenses(vouchers, prevMonthKey),
      };
    },
    [monthKey, prevMonthKey],
  );
  const stat = mirror ? (local ?? server) : (server ?? local);
  if (stat === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Monthly expenses"
      icon={ReceiptTextIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/expenses"
      footerLabel="View expenses"
    >
      <StatValue
        value={money(stat.paisa)}
        caption={<MoMDelta current={stat.paisa} previous={stat.previousPaisa} />}
      />
    </WidgetFrame>
  );
}

/* ---------------------------------- #5 ----------------------------------- */

export function PendingFeesWidget({
  server,
  monthKey,
  prevMonthKey,
}: {
  server?: PendingFeesStat;
  monthKey: MonthKey;
  prevMonthKey: MonthKey;
}) {
  const { mirror, asOfLabel } = useWidgetMode();
  const local = useMirrorValue(
    mirror,
    async (db) =>
      computePendingFees(await db.fee_invoices.toArray(), monthKey, prevMonthKey),
    [monthKey, prevMonthKey],
  );
  const stat = mirror ? (local ?? server) : (server ?? local);
  if (stat === undefined) return <WidgetSkeleton />;
  return (
    <WidgetFrame
      title="Pending fees"
      icon={ClockAlertIcon}
      badge={mirror ? <AsOfBadge label={asOfLabel} /> : undefined}
      footerHref="/fees"
      footerLabel="View dues"
    >
      <StatValue
        value={money(stat.outstandingPaisa)}
        caption={
          <span className="inline-flex flex-wrap gap-x-2">
            <span>{stat.openInvoices} open invoices</span>
            <MoMDelta
              current={stat.currentMonthOutstandingPaisa}
              previous={
                stat.previousMonthOutstandingPaisa === 0
                  ? null
                  : stat.previousMonthOutstandingPaisa
              }
            />
          </span>
        }
      />
    </WidgetFrame>
  );
}
