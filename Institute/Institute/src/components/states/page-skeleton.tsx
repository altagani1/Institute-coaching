import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * Generic page-level skeleton (06 §9). Mirrors the standard page layout:
 * an optional row of stat cards, chart cards, and a table block. Used by
 * segment `loading.tsx` files and as a placeholder for unbuilt widgets;
 * per-surface skeletons (exact table columns) live in `states/skeletons/`.
 */
export function PageSkeleton({
  statCards = 0,
  chartCards = 0,
  table = true,
  tableRows = 8,
  className,
}: {
  /** Number of stat-card placeholders (dashboard-style KPI row). */
  statCards?: number;
  /** Number of chart-card placeholders. */
  chartCards?: number;
  /** Render a table-shaped block. */
  table?: boolean;
  tableRows?: number;
  className?: string;
}) {
  return (
    <div
      aria-busy="true"
      aria-label="Loading"
      className={cn("flex flex-col gap-4", className)}
    >
      {statCards > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: statCards }, (_, i) => (
            <Card key={i}>
              <CardHeader>
                <Skeleton className="h-4 w-24" />
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <Skeleton className="h-7 w-28" />
                <Skeleton className="h-3 w-20" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : null}

      {chartCards > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {Array.from({ length: chartCards }, (_, i) => (
            <Card key={i}>
              <CardHeader>
                <Skeleton className="h-4 w-40" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-64 w-full" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : null}

      {table ? (
        <Card>
          <CardHeader>
            <Skeleton className="h-8 w-64" />
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {Array.from({ length: tableRows }, (_, i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
