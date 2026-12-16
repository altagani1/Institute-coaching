import { Suspense } from "react";
import { forbidden, redirect } from "next/navigation";

import { PlatformSidebar } from "@/features/platform/components/platform-sidebar";
import { ThemeToggle } from "@/components/layout/theme-toggle";
import { UserMenu } from "@/components/layout/user-menu";
import { Separator } from "@/components/ui/separator";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { CHANGE_PASSWORD_ROUTE, PLATFORM_HOME } from "@/lib/auth-routes";
import { getSession } from "@/server/auth/session";

/**
 * Platform-console frame (ADR-2 super-admin surface). The REAL guard —
 * `proxy.ts` only redirects optimistically: a session is required (else
 * `/login`), forced password rotation wins, and any non-`super_admin` role
 * (including an impersonating super admin, whose token reads `admin`)
 * renders `forbidden()` via the Next 16 auth interrupt.
 *
 * The dynamic session read lives in an async child under `<Suspense>` so the
 * route keeps a prerenderable static shell under `cacheComponents`.
 */
async function GuardedPlatformShell({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getSession();
  if (session === null || !session.user.id) {
    redirect(`/login?next=${encodeURIComponent(PLATFORM_HOME)}`);
  }
  if (session.user.mustChangePassword) {
    redirect(CHANGE_PASSWORD_ROUTE);
  }
  if (session.user.role !== "super_admin") {
    forbidden();
  }

  return (
    <SidebarProvider>
      <PlatformSidebar />
      <SidebarInset>
        <header className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-2 border-b bg-background/90 ps-3 pe-3 backdrop-blur supports-[backdrop-filter]:bg-background/75">
          <SidebarTrigger />
          <Separator orientation="vertical" className="me-1 h-5!" />
          <span className="text-sm font-medium">Platform console</span>
          <div className="flex-1" />
          <ThemeToggle />
          <UserMenu />
        </header>
        <div className="flex flex-1 flex-col p-4 md:p-6">{children}</div>
      </SidebarInset>
    </SidebarProvider>
  );
}

function PlatformShellFallback() {
  return (
    <div className="flex min-h-svh flex-col gap-4 p-6">
      <Skeleton className="h-9 w-48" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

export default function PlatformLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Suspense fallback={<PlatformShellFallback />}>
      <GuardedPlatformShell>{children}</GuardedPlatformShell>
    </Suspense>
  );
}
