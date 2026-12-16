"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeftIcon, Building2Icon, PlusIcon } from "lucide-react";

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";

/**
 * Minimal platform-console sidebar (super-admin surface). Reuses the shadcn
 * sidebar primitives; deliberately not the tenant nav config — the platform
 * module sits outside the 15 ADR-10 modules.
 */
export function PlatformSidebar() {
  const pathname = usePathname();

  const items = [
    {
      label: "Institutes",
      href: "/institutes" as const,
      icon: Building2Icon,
      active:
        (pathname === "/institutes" || pathname.startsWith("/institutes/")) &&
        pathname !== "/institutes/new",
    },
    {
      label: "New institute",
      href: "/institutes/new" as const,
      icon: PlusIcon,
      active: pathname === "/institutes/new",
    },
  ];

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <Link href="/institutes">
                <span
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-sm font-bold text-primary-foreground"
                >
                  IE
                </span>
                <span className="flex flex-col gap-0.5 leading-none">
                  <span className="font-semibold">Institute ERP</span>
                  <span className="text-xs text-muted-foreground">
                    Platform console
                  </span>
                </span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Platform</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {items.map((item) => (
                <SidebarMenuItem key={item.href}>
                  <SidebarMenuButton
                    asChild
                    isActive={item.active}
                    tooltip={item.label}
                  >
                    <Link
                      href={item.href}
                      aria-current={item.active ? "page" : undefined}
                    >
                      <item.icon />
                      <span>{item.label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild tooltip="Back to app">
              <Link href="/dashboard">
                <ArrowLeftIcon />
                <span>Back to app</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>

      <SidebarRail />
    </Sidebar>
  );
}
