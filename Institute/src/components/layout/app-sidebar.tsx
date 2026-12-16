"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";
import type { Route } from "next";

import { roleHome } from "@/lib/auth-routes";
import { filterNavGroups, isNavItemActive } from "@/lib/navigation";
import type { Role } from "@/lib/permissions";

/**
 * Application sidebar (06 §10.1): grouped nav from the typed config in
 * `src/lib/navigation.ts`, permission-filtered for the server-provided role
 * (ADR-5 catalog — UI hiding only, the DAL re-checks every request),
 * collapsible to an icon rail, active route highlighted with `aria-current`.
 *
 * TODO(stage-C): render `offlineCapable: false` items disabled with an
 * "online" badge while disconnected (06 §10.1).
 */
export function AppSidebar({
  role,
  instituteName,
}: {
  role: Role;
  instituteName: string | null;
}) {
  const pathname = usePathname();
  const groups = filterNavGroups(role);

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              {/* Role home: teachers land on the portal (07 §7). */}
              <Link href={roleHome(role) as Route}>
                <span
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-sm font-bold text-primary-foreground"
                >
                  {(instituteName ?? "Institute ERP").charAt(0).toUpperCase()}
                </span>
                <span className="flex flex-col gap-0.5 leading-none">
                  <span className="truncate font-semibold">
                    {instituteName ?? "Institute ERP"}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Management System
                  </span>
                </span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {groups.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => {
                  const active = isNavItemActive(item, pathname);
                  return (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        asChild
                        isActive={active}
                        tooltip={item.label}
                      >
                        <Link
                          href={item.href}
                          aria-current={active ? "page" : undefined}
                        >
                          <item.icon />
                          <span>{item.label}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>

      <SidebarRail />
    </Sidebar>
  );
}
