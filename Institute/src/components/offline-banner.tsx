"use client";

import { CloudOffIcon, ShieldAlertIcon, TriangleAlertIcon } from "lucide-react";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useSyncStatus } from "@/offline/use-sync";

/**
 * Global indicator #2 (06 §9): the slim banner under the topbar. Exactly one
 * banner renders at a time, in priority order:
 *
 * 1. **Capture-only re-login banner** (sync-decision §7, graft G3): the
 *    14-day offline grace window has lapsed. Fee and attendance capture
 *    still queue ("never lose a cash collection over a token"); everything
 *    else is read-only and pushes are blocked until re-auth. Persistent and
 *    amber — this is the spec's re-login banner.
 * 2. **Kill-switch message** (05 §6.4): `freeze-writes` blocks new offline
 *    writes; `pause-sync`/`disable-offline` stop the loops. The server's
 *    `message` is shown verbatim when present.
 * 3. **Working-offline notice** while `navigator.onLine` is false.
 *
 * Renders nothing outside an offline-capable session.
 */
export function OfflineBanner() {
  const status = useSyncStatus();
  if (!status.available) return null;

  const { engine } = status;

  if (status.captureOnly) {
    return (
      <BannerShell tone="amber">
        <ShieldAlertIcon className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 text-xs sm:text-sm">
          Your offline sign-in has expired. Fee and attendance capture still
          saves on this device; other changes and syncing resume after you
          sign in again.
        </p>
        <Button asChild size="sm" variant="outline" className="h-7 shrink-0 text-xs">
          <Link href="/login">Sign in</Link>
        </Button>
      </BannerShell>
    );
  }

  if (engine.killSwitch === "freeze-writes") {
    return (
      <BannerShell tone="amber">
        <TriangleAlertIcon className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 text-xs sm:text-sm">
          {engine.killSwitchMessage ??
            "New offline changes are temporarily disabled by the administrator. Existing queued work keeps syncing."}
        </p>
      </BannerShell>
    );
  }

  if (
    engine.killSwitch === "pause-sync" ||
    engine.killSwitch === "disable-offline"
  ) {
    return (
      <BannerShell tone="muted">
        <TriangleAlertIcon className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 text-xs sm:text-sm">
          {engine.killSwitchMessage ??
            "Syncing is temporarily paused by the administrator. Your work keeps saving on this device."}
        </p>
      </BannerShell>
    );
  }

  if (!engine.online) {
    return (
      <BannerShell tone="muted">
        <CloudOffIcon className="size-4 shrink-0" />
        <p className="min-w-0 flex-1 text-xs sm:text-sm">
          Working offline — changes save on this device and sync when
          you&apos;re back online.
        </p>
      </BannerShell>
    );
  }

  return null;
}

function BannerShell({
  tone,
  children,
}: {
  tone: "amber" | "muted";
  children: React.ReactNode;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-center gap-2 border-b px-3 py-1.5",
        tone === "amber"
          ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
          : "bg-muted/60 text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}
