"use client";

import { RefreshCwIcon, TriangleAlertIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Standard error state (06 §9): human message first, machine details
 * (`code`, `requestId`) rendered small for support calls, optional retry.
 * Used by segment `error.tsx` files and inline React Query error branches.
 */
export function ErrorState({
  title = "Something went wrong",
  description = "The problem has been recorded. Try again, and contact support if it keeps happening.",
  code,
  requestId,
  onRetry,
  retryLabel = "Try again",
  className,
}: {
  title?: string;
  description?: string;
  /** ADR-9 error code, e.g. `FEE_RECEIPT_ALREADY_VOIDED`. */
  code?: string;
  /** Correlation id from the error envelope (`req_…`). */
  requestId?: string;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-6 py-16 text-center",
        className,
      )}
    >
      <div className="flex size-12 items-center justify-center rounded-full bg-destructive/10">
        <TriangleAlertIcon
          aria-hidden="true"
          className="size-6 text-destructive"
        />
      </div>
      <div className="flex max-w-sm flex-col gap-1">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {onRetry ? (
        <Button variant="outline" size="sm" className="mt-2" onClick={onRetry}>
          <RefreshCwIcon /> {retryLabel}
        </Button>
      ) : null}
      {(code ?? requestId) ? (
        <p className="mt-2 font-mono text-xs text-muted-foreground">
          {[code, requestId].filter(Boolean).join(" · ")}
        </p>
      ) : null}
    </div>
  );
}
