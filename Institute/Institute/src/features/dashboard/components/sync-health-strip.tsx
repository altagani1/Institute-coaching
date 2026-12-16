"use client";

import { formatDistanceToNowStrict } from "date-fns";
import { ActivityIcon, RefreshCwIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useSyncStatus } from "@/offline/use-sync";

/**
 * Admin sync-health strip (07 §6.3 #14 in the Stage-F widget list):
 * DEVICE-LOCAL truth only — pending outbox count and last full sync, read
 * live from Dexie via `useSyncStatus` (06 §6.3: Dexie owns sync status;
 * never zustand, never the server). Renders nothing outside a sync scope.
 */
export function SyncHealthStrip() {
  const { available, engine, counts, queuedCount, syncNow } = useSyncStatus();
  if (!available) return null;

  const syncing = engine.state === "pushing" || engine.state === "pulling";
  const lastSync =
    engine.lastSyncAt === undefined
      ? "never"
      : formatDistanceToNowStrict(Date.parse(engine.lastSyncAt), {
          addSuffix: true,
        });

  return (
    <Card className="py-3">
      <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 text-sm">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <ActivityIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          Sync health
        </span>
        <span className="text-muted-foreground">
          {queuedCount === 0
            ? "All changes synced"
            : `${queuedCount} change${queuedCount === 1 ? "" : "s"} waiting to sync`}
        </span>
        {counts.dead > 0 ? (
          <Badge variant="destructive">{counts.dead} failed</Badge>
        ) : null}
        {!engine.online ? <Badge variant="outline">offline</Badge> : null}
        <span className="text-xs text-muted-foreground">
          last sync {lastSync}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          onClick={syncNow}
          disabled={syncing || !engine.online}
        >
          <RefreshCwIcon aria-hidden="true" className={syncing ? "animate-spin" : undefined} />
          {syncing ? "Syncing…" : "Sync now"}
        </Button>
      </CardContent>
    </Card>
  );
}
