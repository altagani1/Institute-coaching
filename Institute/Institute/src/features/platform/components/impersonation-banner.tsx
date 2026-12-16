"use client";

import { useRouter } from "next/navigation";
import * as React from "react";
import { ShieldAlertIcon } from "lucide-react";
import { useSession } from "next-auth/react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

import { stopImpersonationAction } from "../actions";

/**
 * Persistent impersonation banner (06 §10.1, ADR-2): rendered across the
 * `(institute)` shell whenever the session carries `onBehalfOf`. Not
 * dismissible by design — the only exit is Stop (or the 60-minute expiry).
 * Session data arrives via the SessionProvider, so the banner also appears/
 * disappears on the ~4-minute poll without a full navigation.
 */
export function ImpersonationBanner() {
  const router = useRouter();
  const { data: session, update } = useSession();
  const [pending, startTransition] = React.useTransition();

  const user = session?.user;
  if (user?.onBehalfOf === undefined) return null;

  const endsAt =
    user.impersonationExpiresAt !== undefined
      ? new Intl.DateTimeFormat("en", {
          hour: "numeric",
          minute: "2-digit",
        }).format(new Date(user.impersonationExpiresAt))
      : null;

  function onStop() {
    startTransition(async () => {
      const result = await stopImpersonationAction();
      if (result.ok) {
        // Pull the re-minted (super admin) session into the client cache
        // before navigating back to the platform console.
        await update();
        router.replace(result.data.redirectTo as never);
        router.refresh();
      } else {
        toast.error("Could not stop impersonation. Please try again.");
      }
    });
  }

  return (
    <div
      role="status"
      className="flex items-center gap-2 border-b border-amber-300 bg-amber-100 px-3 py-1.5 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
    >
      <ShieldAlertIcon className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        Acting as Admin of{" "}
        <span className="font-semibold">
          {user.instituteName ?? "this institute"}
        </span>
        {endsAt !== null && <> · ends {endsAt}</>}
      </span>
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={onStop}
        className="ms-auto h-7 shrink-0 border-amber-400 bg-transparent text-amber-950 hover:bg-amber-200 dark:border-amber-600 dark:text-amber-100 dark:hover:bg-amber-900"
      >
        {pending ? "Stopping…" : "Stop"}
      </Button>
    </div>
  );
}
