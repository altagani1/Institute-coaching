"use client";

import { parseAsStringLiteral, useQueryState } from "nuqs";
import * as React from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { todayInZone } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { usePermission } from "@/hooks/use-permission";

import { useMonthlyExpenseSummary, useOfflineDb } from "../hooks";
import {
  civilToPeriodKey,
  PERIOD_KEY_PATTERN,
  type PeriodKey,
} from "../schemas";
import { CategoriesTab } from "./categories-tab";
import { RecurringTab } from "./recurring-tab";
import { SalariesTab } from "./salaries-tab";
import { VouchersTab } from "./vouchers-tab";

/**
 * /expenses — Class-B offline shell (08 §2, 06 §2.1): month cards + tabs.
 * Vouchers and Categories read the Dexie mirror (receptionist + admin);
 * Salaries reads the admin mirror; Recurring is online-only (category O).
 * The month picker scopes the cards, vouchers and salaries together.
 */

const TABS = ["vouchers", "recurring", "salaries", "categories"] as const;

function SummaryCard({
  title,
  value,
  hint,
}: {
  title: string;
  value: string;
  hint?: string;
}) {
  return (
    <Card className="gap-2 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-xs font-medium text-muted-foreground">
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        <div className="text-xl font-semibold tabular-nums">{value}</div>
        {hint === undefined ? null : (
          <p className="text-xs text-muted-foreground">{hint}</p>
        )}
      </CardContent>
    </Card>
  );
}

export function ExpensesScreen() {
  const db = useOfflineDb();
  const canUpdate = usePermission("expenses:update");
  const canApprove = usePermission("expenses:approve");

  const currentPeriod = civilToPeriodKey(todayInZone("Asia/Karachi"));
  const [tab, setTab] = useQueryState(
    "tab",
    parseAsStringLiteral(TABS).withDefault("vouchers"),
  );
  const [monthParam, setMonthParam] = useQueryState("month", {
    defaultValue: currentPeriod,
  });
  const period: PeriodKey = PERIOD_KEY_PATTERN.test(monthParam)
    ? monthParam
    : currentPeriod;

  const summary = useMonthlyExpenseSummary(db, period);

  return (
    <>
      <PageHeader
        title="Expenses"
        description="Vouchers, recurring bills, payroll, and categories."
        actions={
          <Input
            type="month"
            value={period}
            onChange={(event) => void setMonthParam(event.target.value)}
            className="w-40"
            aria-label="Month"
          />
        }
      />
      {db === null ? (
        <PageSkeleton statCards={4} table tableRows={8} />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <SummaryCard
              title="This month"
              value={summary === undefined ? "—" : formatPKR(summary.totalPaisa)}
              hint={
                summary === undefined
                  ? undefined
                  : `${summary.voucherCount} voucher(s)`
              }
            />
            <SummaryCard
              title="Awaiting review"
              value={summary === undefined ? "—" : String(summary.awaitingReviewCount)}
              hint="Recorded, not yet approved"
            />
            <SummaryCard
              title="Salaries paid"
              value={
                summary === undefined ? "—" : formatPKR(summary.salariesPaidPaisa)
              }
              hint="Net, this month"
            />
            <SummaryCard
              title="Unsynced"
              value={summary === undefined ? "—" : String(summary.unsyncedCount)}
              hint="Saved on this device"
            />
          </div>

          <Tabs value={tab} onValueChange={(value) => void setTab(value as (typeof TABS)[number])}>
            <TabsList>
              <TabsTrigger value="vouchers">Vouchers</TabsTrigger>
              {canUpdate ? (
                <TabsTrigger value="recurring">Recurring</TabsTrigger>
              ) : null}
              {canApprove ? (
                <TabsTrigger value="salaries">Salaries</TabsTrigger>
              ) : null}
              <TabsTrigger value="categories">Categories</TabsTrigger>
            </TabsList>
            <TabsContent value="vouchers" className="mt-3">
              <VouchersTab db={db} period={period} />
            </TabsContent>
            {canUpdate ? (
              <TabsContent value="recurring" className="mt-3">
                <RecurringTab db={db} />
              </TabsContent>
            ) : null}
            {canApprove ? (
              <TabsContent value="salaries" className="mt-3">
                <SalariesTab db={db} period={period} />
              </TabsContent>
            ) : null}
            <TabsContent value="categories" className="mt-3">
              <CategoriesTab db={db} />
            </TabsContent>
          </Tabs>
        </div>
      )}
    </>
  );
}
