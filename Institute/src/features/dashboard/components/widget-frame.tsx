import type { Route } from "next";
import Link from "next/link";
import { ArrowDownRightIcon, ArrowUpRightIcon, type LucideIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * The one reusable dashboard widget frame (07 §6.2): title + icon header,
 * content slot, optional footer deep-link ("every number links through to
 * the owning module", 07 §6.4) and the offline "as of last sync" badge slot.
 * Server-renderable — client widget boundaries compose it with live values.
 * Calm by doctrine: no motion, bounded height (≤ ~360px per widget).
 */
export function WidgetFrame({
  title,
  icon: Icon,
  badge,
  footerHref,
  footerLabel,
  className,
  children,
}: {
  title: string;
  icon?: LucideIcon;
  /** Offline badge slot (see {@link AsOfBadge}) or any status chip. */
  badge?: React.ReactNode;
  footerHref?: Route;
  footerLabel?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className={cn("max-h-[360px] gap-3 overflow-hidden py-4", className)}>
      <CardHeader className="flex flex-row items-center justify-between gap-2 px-4">
        <CardTitle className="text-sm font-medium text-muted-foreground">
          {title}
        </CardTitle>
        <div className="flex items-center gap-2">
          {badge}
          {Icon ? (
            <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex-1 overflow-hidden px-4">{children}</CardContent>
      {footerHref !== undefined ? (
        <CardFooter className="px-4 pt-0">
          <Link
            href={footerHref}
            className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {footerLabel ?? "View all"}
          </Link>
        </CardFooter>
      ) : null}
    </Card>
  );
}

/** Amber "computed from the local mirror" badge (07 §6.2 (b), sync §10). */
export function AsOfBadge({ label }: { label: string | null }) {
  return (
    <Badge
      variant="outline"
      className="border-amber-500/50 text-amber-700 dark:text-amber-400"
    >
      {label === null ? "offline" : `as of last sync ${label}`}
    </Badge>
  );
}

/** Big stat number + optional caption — the stat-card content slot. */
export function StatValue({
  value,
  caption,
  tone = "default",
}: {
  value: string;
  caption?: React.ReactNode;
  tone?: "default" | "amber";
}) {
  return (
    <div className="flex flex-col gap-1">
      <span
        className={cn(
          "text-2xl font-semibold tracking-tight tabular-nums",
          tone === "amber" && "text-amber-600 dark:text-amber-400",
        )}
      >
        {value}
      </span>
      {caption !== undefined ? (
        <span className="text-xs text-muted-foreground">{caption}</span>
      ) : null}
    </div>
  );
}

/**
 * Month-over-month delta caption (widgets #3–#5). Renders nothing when the
 * previous month has no basis (null / 0) — an honest dash beats a fake %.
 */
export function MoMDelta({
  current,
  previous,
}: {
  current: number;
  previous: number | null;
}) {
  if (previous === null || previous === 0) {
    return <span>— vs last month</span>;
  }
  const pct = ((current - previous) / previous) * 100;
  const up = pct >= 0;
  const Arrow = up ? ArrowUpRightIcon : ArrowDownRightIcon;
  return (
    <span className="inline-flex items-center gap-0.5">
      <Arrow aria-hidden="true" className="size-3" />
      {`${Math.abs(pct).toFixed(1)}% vs last month`}
    </span>
  );
}

/** Instant-render skeleton — the Suspense fallback for every widget. */
export function WidgetSkeleton({
  lines = 2,
  className,
}: {
  lines?: number;
  className?: string;
}) {
  return (
    <Card className={cn("max-h-[360px] gap-3 py-4", className)}>
      <CardHeader className="px-4">
        <Skeleton className="h-4 w-28" />
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-4">
        <Skeleton className="h-8 w-24" />
        {Array.from({ length: Math.max(lines - 1, 0) }, (_, i) => (
          <Skeleton key={i} className="h-3 w-full" />
        ))}
      </CardContent>
    </Card>
  );
}
