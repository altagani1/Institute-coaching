"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { SearchIcon } from "lucide-react";

import { SyncStatus } from "@/components/layout/sync-status";
import { ThemeToggle } from "@/components/layout/theme-toggle";
import { UserMenu } from "@/components/layout/user-menu";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { buildBreadcrumbs } from "@/lib/navigation";
import { useUiStore } from "@/stores/ui-store";

/**
 * Application topbar (06 §10.1, left→right): sidebar toggle · breadcrumbs ·
 * spacer · global search (⌘K) · sync badge · notifications bell · theme
 * toggle · profile menu.
 *
 * Pass `breadcrumbs` to override the pathname-derived trail (e.g. detail
 * pages that need entity names). `bell` is the notifications-bell slot —
 * a feature component (`features/notifications`) the `components` layer must
 * not import directly (ADR-1 boundaries; same injection as AppShell's
 * `banner`), so the `(institute)` layout supplies it.
 */
export function Topbar({
  breadcrumbs,
  bell,
}: {
  breadcrumbs?: React.ReactNode;
  bell?: React.ReactNode;
}) {
  const pathname = usePathname();
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const crumbs = buildBreadcrumbs(pathname);

  return (
    <header
      data-slot="topbar"
      className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-2 border-b bg-background/90 ps-3 pe-3 backdrop-blur supports-[backdrop-filter]:bg-background/75"
    >
      <SidebarTrigger />
      <Separator orientation="vertical" className="me-1 h-5!" />

      {breadcrumbs ?? (
        <Breadcrumb className="hidden sm:block">
          <BreadcrumbList>
            {crumbs.map((crumb, index) => {
              const isLast = index === crumbs.length - 1;
              return (
                <React.Fragment key={`${crumb.label}-${index}`}>
                  {index > 0 && <BreadcrumbSeparator />}
                  <BreadcrumbItem>
                    {isLast || crumb.href === undefined ? (
                      <BreadcrumbPage>{crumb.label}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink asChild>
                        <Link href={crumb.href}>{crumb.label}</Link>
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </React.Fragment>
              );
            })}
          </BreadcrumbList>
        </Breadcrumb>
      )}

      <div className="flex-1" />

      <Button
        variant="outline"
        size="sm"
        className="w-9 justify-center gap-2 px-0 text-muted-foreground sm:w-56 sm:justify-start sm:px-2.5"
        onClick={() => setCommandPaletteOpen(true)}
      >
        <SearchIcon />
        <span className="hidden sm:inline-flex">Search…</span>
        <kbd className="pointer-events-none ms-auto hidden items-center gap-0.5 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground select-none sm:inline-flex">
          ⌘K
        </kbd>
      </Button>

      <SyncStatus />

      {bell}

      <ThemeToggle />
      <UserMenu />
    </header>
  );
}
