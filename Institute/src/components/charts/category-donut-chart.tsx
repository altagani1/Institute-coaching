"use client";

import * as React from "react";
import { Cell, Pie, PieChart } from "recharts";

import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { formatPKR } from "@/lib/money";

/**
 * Generic category donut over PKR amounts (06 §8.1 wrapper tier). Slices are
 * colored from the `--chart-1..5` theme tokens, cycling. Client-only and
 * lazy-loaded by consumers.
 */
export interface CategorySlice {
  key: string;
  name: string;
  valuePaisa: number;
}

const SLICE_TOKENS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
] as const;

export function CategoryDonutChart({
  data,
  className,
}: {
  data: CategorySlice[];
  className?: string;
}) {
  const config: ChartConfig = React.useMemo(() => {
    const entries: ChartConfig = {};
    data.forEach((slice, index) => {
      entries[slice.key] = {
        label: slice.name,
        color: SLICE_TOKENS[index % SLICE_TOKENS.length],
      };
    });
    return entries;
  }, [data]);

  return (
    <ChartContainer config={config} className={className ?? "h-56 w-full"}>
      <PieChart>
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              hideLabel
              formatter={(value, name) => (
                <div className="flex w-full items-center justify-between gap-4">
                  <span className="text-muted-foreground">{String(name)}</span>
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
        <Pie
          data={data}
          dataKey="valuePaisa"
          nameKey="name"
          innerRadius={48}
          strokeWidth={2}
        >
          {data.map((slice, index) => (
            <Cell
              key={slice.key}
              fill={SLICE_TOKENS[index % SLICE_TOKENS.length]}
            />
          ))}
        </Pie>
        <ChartLegend content={<ChartLegendContent nameKey="name" />} />
      </PieChart>
    </ChartContainer>
  );
}
