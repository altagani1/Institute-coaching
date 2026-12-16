"use client";

import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { formatPKR } from "@/lib/money";

/**
 * Generic month-keyed PKR bar chart (06 §8.1 wrapper tier): fed serializable
 * `{ month: 'YYYY-MM', valuePaisa: number }` points (paisa as safe-integer
 * number across the DTO edge, ADR-7). Client-only and lazy-loaded by its
 * consumers — recharts must stay off the shell's critical path.
 */
export interface MonthPoint {
  month: string;
  valuePaisa: number;
}

const MONTH_LABELS = new Intl.DateTimeFormat("en-PK", { month: "short" });

function monthLabel(monthKey: string): string {
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month)) return monthKey;
  return MONTH_LABELS.format(Date.UTC(year, month - 1, 1));
}

export function MonthBarChart({
  data,
  label,
  className,
}: {
  data: MonthPoint[];
  label: string;
  className?: string;
}) {
  const config: ChartConfig = {
    valuePaisa: { label, color: "var(--chart-1)" },
  };
  return (
    <ChartContainer config={config} className={className ?? "h-56 w-full"}>
      <BarChart data={data} margin={{ left: 4, right: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="month"
          tickLine={false}
          axisLine={false}
          tickFormatter={monthLabel}
        />
        <YAxis
          width={52}
          tickLine={false}
          axisLine={false}
          tickFormatter={(value: number) =>
            formatPKR(BigInt(Math.trunc(value)), { compact: true })
          }
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              labelFormatter={(value) => monthLabel(String(value))}
              formatter={(value) => (
                <div className="flex w-full items-center justify-between gap-4">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="font-mono font-medium tabular-nums">
                    {typeof value === "number"
                      ? formatPKR(BigInt(Math.trunc(value)))
                      : String(value)}
                  </span>
                </div>
              )}
            />
          }
        />
        <Bar dataKey="valuePaisa" fill="var(--color-valuePaisa)" radius={4} />
      </BarChart>
    </ChartContainer>
  );
}
