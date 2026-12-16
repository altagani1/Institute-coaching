"use client";

import { CommandPalette } from "@/components/command-palette";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { Topbar } from "@/components/layout/topbar";
import { OfflineBanner } from "@/components/offline-banner";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import type { Role } from "@/lib/permissions";
import { useUiStore } from "@/stores/ui-store";

/**
 * The application frame (06 §10.1): collapsible sidebar + topbar +
 * scrollable content. Client-component chrome; the `(institute)` layout's
 * server guard supplies `role`/`instituteName` (both serializable) and the
 * optional `banner` slot (impersonation banner — a feature component the
 * `components` layer must not import directly, ADR-1 boundaries).
 */
export function AppShell({
  role,
  instituteName,
  banner,
  bell,
  children,
}: {
  role: Role;
  instituteName: string | null;
  banner?: React.ReactNode;
  /** Notifications-bell slot (feature component — injected like `banner`). */
  bell?: React.ReactNode;
  children: React.ReactNode;
}) {
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);

  return (
    <SidebarProvider open={sidebarOpen} onOpenChange={setSidebarOpen}>
      {/* Skip link — first tab stop (a11y commitment #5). */}
      <a
        href="#main-content"
        className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground focus-visible:not-sr-only focus-visible:absolute focus-visible:start-2 focus-visible:top-2"
      >
        Skip to content
      </a>

      <AppSidebar role={role} instituteName={instituteName} />

      <SidebarInset>
        {banner}
        <Topbar bell={bell} />
        {/* 06 §9 indicator #2: offline / capture-only / kill-switch banner. */}
        <OfflineBanner />
        <div
          id="main-content"
          tabIndex={-1}
          className="flex flex-1 flex-col p-4 outline-none md:p-6"
        >
          {children}
        </div>
      </SidebarInset>

      <CommandPalette />
    </SidebarProvider>
  );
}
