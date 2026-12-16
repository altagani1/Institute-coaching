"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import {
  CalendarCheckIcon,
  ReceiptTextIcon,
  UserPlusIcon,
  WalletIcon,
} from "lucide-react";

import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { flattenNavItems } from "@/lib/navigation";
import { useUiStore } from "@/stores/ui-store";

/**
 * Global command palette (06 §8.3), bound to ⌘K / Ctrl+K.
 *
 * v1 scope: navigation + quick actions that navigate. Student quick-search
 * against Dexie indexes joins in stage C/D; argument-taking commands are an
 * open question (06 open question 3).
 *
 * TODO(stage-B): permission-filter items (ADR-5 catalog).
 * TODO(stage-C): mark online-only items while disconnected.
 */
const QUICK_ACTIONS: {
  label: string;
  href: Route;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { label: "Record payment", href: "/fees", icon: WalletIcon },
  { label: "Mark attendance", href: "/attendance", icon: CalendarCheckIcon },
  { label: "New admission", href: "/students/new", icon: UserPlusIcon },
  { label: "New expense", href: "/expenses", icon: ReceiptTextIcon },
];

export function CommandPalette() {
  const router = useRouter();
  const open = useUiStore((s) => s.commandPaletteOpen);
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const toggle = useUiStore((s) => s.toggleCommandPalette);
  const navItems = flattenNavItems();

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        toggle();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [toggle]);

  const runNavigate = (href: Route) => {
    setOpen(false);
    router.push(href);
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Command palette"
      description="Search pages and quick actions"
    >
      <CommandInput placeholder="Search pages and actions…" />
      <CommandList>
        <CommandEmpty>No results found.</CommandEmpty>
        <CommandGroup heading="Quick actions">
          {QUICK_ACTIONS.map((action) => (
            <CommandItem
              key={action.label}
              onSelect={() => runNavigate(action.href)}
            >
              <action.icon />
              {action.label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup heading="Go to">
          {navItems.map((item) => (
            <CommandItem
              key={item.href}
              onSelect={() => runNavigate(item.href)}
            >
              <item.icon />
              {item.label}
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
