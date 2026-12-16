import { Suspense } from "react";
import { redirect } from "next/navigation";

import { AppShell } from "@/components/layout/app-shell";
import { Skeleton } from "@/components/ui/skeleton";
import { NotificationBell } from "@/features/notifications/components/notification-bell";
import { ImpersonationBanner } from "@/features/platform/components/impersonation-banner";
import { CHANGE_PASSWORD_ROUTE, PLATFORM_HOME } from "@/lib/auth-routes";
import { getSession } from "@/server/auth/session";

/**
 * Tenant app frame with the REAL session guard (04 §2.2 — `proxy.ts` only
 * redirects optimistically):
 *
 * - no session → `/login` (proxy normally catches this first and preserves
 *   `?next=`; this is the layer that holds when the proxy is bypassed);
 * - forced password rotation wins over everything;
 * - a plain `super_admin` session has NO tenant context (ADR-2 — tenant
 *   access is impersonation-only), so it is sent to the platform console;
 *   during impersonation the session reads role `admin` + target institute
 *   and passes through, under the persistent amber banner.
 *
 * The dynamic session read lives in an async child under `<Suspense>`, so
 * Class-B pages keep a prerenderable static shell under `cacheComponents`
 * (stage C's offline `/shell` entry composes `AppShell` directly with the
 * Dexie `session_cache` snapshot instead of this server guard).
 */
async function GuardedShell({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (session === null || !session.user.id) {
    redirect("/login");
  }
  const { user } = session;
  if (user.mustChangePassword) {
    redirect(CHANGE_PASSWORD_ROUTE);
  }
  if (user.role === "super_admin") {
    redirect(PLATFORM_HOME);
  }

  return (
    <AppShell
      role={user.role}
      instituteName={user.instituteName}
      banner={<ImpersonationBanner />}
      bell={<NotificationBell />}
    >
      {children}
    </AppShell>
  );
}

function ShellFallback() {
  return (
    <div className="flex min-h-svh gap-4 p-4">
      <Skeleton className="hidden h-full w-60 md:block" />
      <div className="flex flex-1 flex-col gap-4">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    </div>
  );
}

export default function InstituteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Suspense fallback={<ShellFallback />}>
      <GuardedShell>{children}</GuardedShell>
    </Suspense>
  );
}
