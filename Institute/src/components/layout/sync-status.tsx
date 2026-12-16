"use client";

import * as React from "react";
import { formatDistanceToNowStrict } from "date-fns";
import {
  CheckIcon,
  ClockIcon,
  CloudOffIcon,
  DownloadIcon,
  LoaderCircleIcon,
  LogInIcon,
  PauseIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
  Trash2Icon,
} from "lucide-react";
import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { DeadOutboxEntry, OutboxEntry } from "@/offline/db";
import { useSyncQueue, useSyncStatus } from "@/offline/use-sync";

/**
 * The topbar sync pill (06 §9 global indicator #1, 05 §5.4): reports
 * UNSYNCED WORK, not connectivity — a device can be online with a wedged
 * queue or offline with an empty one. Clicking opens the queue drawer
 * popover: FIFO items with human labels + ages, dead letters with reasons
 * and retry/discard, and a manual "Sync now".
 *
 * Deliberately CALM: no flashing or motion beyond the syncing spinner;
 * state changes announce via `aria-live="polite"` (a11y commitment #7).
 */

/** Human labels for known mutation types; graceful fallback for the rest. */
export function humanizeMutationType(type: string): string {
  const labels: Record<string, string> = {
    "master.create": "New record",
    "master.update": "Record update",
    "students.admit": "Admission",
    "fees.recordPayment": "Fee payment",
    "expenses.createVoucher": "Expense voucher",
    "attendance.markSheet": "Attendance sheet",
    "marks.enterMarks": "Marks entry",
  };
  const known = labels[type];
  if (known !== undefined) return known;
  const verb = type.split(".")[1] ?? type;
  const spaced = verb.replace(/([A-Z])/g, " $1").toLowerCase().trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function relative(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return undefined;
  return formatDistanceToNowStrict(time, { addSuffix: true });
}

type PillTone = "neutral" | "muted" | "amber" | "red";

interface PillView {
  tone: PillTone;
  icon: React.ReactNode;
  label: string;
  /** Longer explanation for the tooltip / popover header. */
  detail: string;
}

const TONE_CLASSES: Record<PillTone, string> = {
  neutral: "text-muted-foreground",
  muted: "text-muted-foreground",
  amber:
    "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  red: "border-destructive/50 bg-destructive/10 text-destructive",
};

function usePeriodicRerender(intervalMs: number): void {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
}

function QueueRow({ entry }: { entry: OutboxEntry }) {
  return (
    <div className="flex items-center gap-2 py-1.5 text-sm">
      <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {humanizeMutationType(entry.type)}
      </span>
      {entry.status === "parked" && (
        <Badge variant="outline" className="text-[10px]">
          waiting
        </Badge>
      )}
      <span className="shrink-0 text-xs text-muted-foreground">
        {relative(entry.enqueuedAt) ?? ""}
      </span>
    </div>
  );
}

function DeadLetterRow({
  entry,
  onRetry,
  onDiscard,
}: {
  entry: DeadOutboxEntry;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="flex flex-col gap-1 py-2 text-sm">
      <div className="flex items-center gap-2">
        <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" />
        <span className="min-w-0 flex-1 truncate font-medium">
          {humanizeMutationType(entry.type)}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {relative(entry.deadAt) ?? ""}
        </span>
      </div>
      <p className="line-clamp-2 ps-5 text-xs text-muted-foreground">
        {entry.error.message}
        <span className="ms-1 font-mono text-[10px]">{entry.error.code}</span>
      </p>
      <div className="flex gap-1 ps-5">
        <Button variant="outline" size="sm" className="h-6 gap-1 px-2 text-xs" onClick={onRetry}>
          <RotateCcwIcon className="size-3" /> Retry
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-muted-foreground"
          onClick={onDiscard}
        >
          <Trash2Icon className="size-3" /> Dismiss
        </Button>
      </div>
    </div>
  );
}

export function SyncStatus() {
  const status = useSyncStatus();
  const queue = useSyncQueue();
  // Keep the relative times honest without any visual churn beyond text.
  usePeriodicRerender(30_000);

  if (!status.available) {
    // Outside an offline-capable session (platform console, impersonation):
    // keep the topbar layout stable with the neutral placeholder.
    return (
      <Badge
        variant="outline"
        aria-label="Sync is not active for this session"
        className="min-w-8 justify-center text-muted-foreground"
      >
        —
      </Badge>
    );
  }

  const { engine, counts, queuedCount } = status;
  const syncing = engine.state === "pushing" || engine.state === "pulling";
  const lastSynced = relative(engine.lastSyncAt);

  let view: PillView;
  if (engine.state === "blocked") {
    view = {
      tone: "red",
      icon: <DownloadIcon className="size-3.5" />,
      label: "Update required",
      detail:
        "This app version is too old to sync. Your queued work is safe and will push after the update.",
    };
  } else if (counts.dead > 0) {
    view = {
      tone: "red",
      icon: <TriangleAlertIcon className="size-3.5" />,
      label: `${counts.dead} failed`,
      detail:
        "Some changes were rejected by the server and need attention. Open for details.",
    };
  } else if (engine.state === "unauthenticated") {
    view = {
      tone: "amber",
      icon: <LogInIcon className="size-3.5" />,
      label: "Sign in to sync",
      detail:
        queuedCount > 0
          ? `${queuedCount} change${queuedCount === 1 ? "" : "s"} saved on this device — they sync after you sign in.`
          : "Sign in to resume syncing.",
    };
  } else if (!engine.online) {
    view = {
      tone: "muted",
      icon: <CloudOffIcon className="size-3.5" />,
      label:
        queuedCount > 0 ? `Offline · ${queuedCount} queued` : "Working offline",
      detail:
        "Changes save on this device and sync automatically when you're back online.",
    };
  } else if (syncing) {
    view = {
      tone: "neutral",
      icon: <LoaderCircleIcon className="size-3.5 animate-spin" />,
      label: "Syncing…",
      detail: "Pushing local changes and pulling updates.",
    };
  } else if (engine.state === "paused") {
    view = {
      tone: "amber",
      icon: <PauseIcon className="size-3.5" />,
      label: "Sync paused",
      detail:
        engine.killSwitchMessage ??
        "Syncing is temporarily paused by the administrator. Local capture continues.",
    };
  } else if (queuedCount > 0) {
    view = {
      tone: "amber",
      icon: <ClockIcon className="size-3.5" />,
      label: `${queuedCount} pending`,
      detail:
        engine.state === "backoff"
          ? `Sync is retrying${engine.nextAttemptAt !== undefined ? ` (next attempt ${relative(engine.nextAttemptAt) ?? "soon"})` : ""}. Changes are safe on this device.`
          : "Changes saved on this device are waiting to sync.",
    };
  } else if (engine.state === "backoff") {
    view = {
      tone: "muted",
      icon: <RefreshCwIcon className="size-3.5" />,
      label: "Retrying…",
      detail: `Last attempt failed${engine.lastError !== undefined ? ` (${engine.lastError.code})` : ""}; retrying automatically.`,
    };
  } else if (engine.lastSyncAt === undefined) {
    // Never completed a run on this device (e.g. registration still
    // pending): saying "Synced" here would be a lie — the mirror is empty.
    view = {
      tone: "muted",
      icon: <ClockIcon className="size-3.5" />,
      label: "Waiting for first sync…",
      detail:
        "This device hasn't completed its first sync yet. It happens automatically.",
    };
  } else {
    view = {
      tone: "neutral",
      icon: <CheckIcon className="size-3.5" />,
      label: `Synced ${lastSynced ?? ""}`.trim(),
      detail: "All changes are synced.",
    };
  }

  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              aria-live="polite"
              aria-label={`Sync status: ${view.label}`}
              className={cn(
                "h-7 gap-1.5 rounded-full px-2.5 text-xs font-medium",
                TONE_CLASSES[view.tone],
              )}
            >
              {view.icon}
              <span className="hidden sm:inline">{view.label}</span>
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{view.detail}</TooltipContent>
      </Tooltip>

      <PopoverContent align="end" className="w-80 p-0">
        <div className="flex items-center justify-between gap-2 p-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">{view.label}</p>
            <p className="truncate text-xs text-muted-foreground">
              {lastSynced === undefined
                ? "Not synced yet on this device"
                : `Last synced ${lastSynced}`}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1 text-xs"
            disabled={syncing || engine.state === "blocked"}
            onClick={status.syncNow}
          >
            <RefreshCwIcon
              className={cn("size-3", syncing && "animate-spin")}
            />
            Sync now
          </Button>
        </div>

        {engine.state === "unauthenticated" && (
          <>
            <Separator />
            <div className="flex items-center justify-between gap-2 p-3">
              <p className="text-xs text-muted-foreground">
                Your session needs a refresh before syncing can resume.
              </p>
              <Button asChild size="sm" className="h-7 text-xs">
                <Link href="/login">Sign in</Link>
              </Button>
            </div>
          </>
        )}

        {(queue.queued.length > 0 || queue.dead.length > 0) && (
          <>
            <Separator />
            <ScrollArea className="max-h-72">
              <div className="p-3 pt-2">
                {queue.dead.length > 0 && (
                  <div className="mb-1">
                    <p className="pb-1 text-xs font-medium text-destructive">
                      Needs attention
                    </p>
                    {queue.dead.map((entry) => (
                      <DeadLetterRow
                        key={entry.mutationId}
                        entry={entry}
                        onRetry={() => {
                          void queue.retryDeadLetter(entry.mutationId);
                        }}
                        onDiscard={() => {
                          void queue.discardDeadLetter(entry.mutationId);
                        }}
                      />
                    ))}
                  </div>
                )}
                {queue.queued.length > 0 && (
                  <div>
                    <p className="pb-1 text-xs font-medium text-muted-foreground">
                      Waiting to sync
                    </p>
                    {queue.queued.map((entry) => (
                      <QueueRow key={entry.mutationId} entry={entry} />
                    ))}
                  </div>
                )}
              </div>
            </ScrollArea>
          </>
        )}

        {engine.killSwitchMessage !== undefined &&
          engine.killSwitch !== "none" && (
            <>
              <Separator />
              <p className="p-3 text-xs text-muted-foreground">
                {engine.killSwitchMessage}
              </p>
            </>
          )}
      </PopoverContent>
    </Popover>
  );
}
