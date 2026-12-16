"use client";

import { ChevronDownIcon, MegaphoneIcon } from "lucide-react";
import * as React from "react";

import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { OfflineDb } from "@/offline/db";

import { markAnnouncementReadAction } from "../actions";
import {
  useAnnouncementTargets,
  usePublishedAnnouncements,
  useTargetLabelLookup,
  type AnnouncementMirrorRow,
} from "../hooks";
import { targetLabel } from "../schemas";
import { formatInstant } from "./format";

/**
 * Reader surface (teachers; every role offline): published announcements
 * from the Dexie mirror (category R pull — readable with zero connectivity,
 * 06 §8.4). Expanding a card fires the fire-and-forget `announcement_reads`
 * upsert (08 §3.3) — best-effort: offline reads simply aren't tracked
 * (read receipts are online-only category O data).
 */

function ReaderCard({
  row,
  audience,
  online,
}: {
  row: AnnouncementMirrorRow;
  audience: string[];
  online: boolean;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const tracked = React.useRef(false);

  const toggle = (): void => {
    const next = !expanded;
    setExpanded(next);
    if (next && !tracked.current && online) {
      tracked.current = true;
      // Fire-and-forget: a failed receipt never disturbs reading.
      void markAnnouncementReadAction({ announcementId: row.id }).catch(
        () => undefined,
      );
    }
  };

  return (
    <Card className="gap-2 py-4">
      <CardHeader className="px-4">
        <button
          type="button"
          className="flex w-full items-start justify-between gap-2 text-left"
          onClick={toggle}
          aria-expanded={expanded}
        >
          <div className="flex min-w-0 flex-col gap-1">
            <CardTitle className="text-sm">{row.title}</CardTitle>
            <span className="text-xs text-muted-foreground">
              {formatInstant(row.publish_at)}
              {row.expires_at !== null
                ? ` · until ${formatInstant(row.expires_at)}`
                : ""}
            </span>
          </div>
          <ChevronDownIcon
            className={cn(
              "mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </button>
      </CardHeader>
      {expanded ? (
        <CardContent className="flex flex-col gap-2 px-4">
          <p className="text-sm whitespace-pre-wrap">{row.body}</p>
          {audience.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {audience.map((label) => (
                <Badge key={label} variant="outline">
                  {label}
                </Badge>
              ))}
            </div>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}

export function PublishedReader({
  db,
  online,
}: {
  db: OfflineDb | null;
  online: boolean;
}) {
  const announcements = usePublishedAnnouncements(db);
  const targets = useAnnouncementTargets(db);
  const lookup = useTargetLabelLookup(db);

  if (announcements === undefined) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className="h-16 w-full" />
        ))}
      </div>
    );
  }
  if (announcements.length === 0) {
    return (
      <EmptyState
        icon={MegaphoneIcon}
        title="No announcements"
        description="Published announcements appear here — readable offline too."
      />
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {announcements.map((row) => (
        <ReaderCard
          key={row.id}
          row={row}
          online={online}
          audience={
            lookup === undefined
              ? []
              : (targets?.get(row.id) ?? []).map((t) => targetLabel(t, lookup))
          }
        />
      ))}
    </div>
  );
}
