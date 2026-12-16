"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { KeyRoundIcon, LockIcon, LogInIcon, LogOutIcon } from "lucide-react";
import { signOut, useSession } from "next-auth/react";

import type { Role } from "@/lib/permissions";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";

const ROLE_LABELS: Record<Role, string> = {
  super_admin: "Super admin",
  admin: "Admin",
  teacher: "Teacher",
  receptionist: "Receptionist",
};

function initials(name: string | null | undefined): string {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/).slice(0, 2);
  return parts.map((part) => part[0]?.toUpperCase() ?? "").join("") || "?";
}

/**
 * Topbar profile menu (06 §10.1): user name, role badge, institute name,
 * change password, logout. Session data arrives client-side via the
 * SessionProvider (`/api/v1/auth/session`) so the shell itself stays a
 * static, offline-precachable Class-B surface.
 */
export function UserMenu() {
  const router = useRouter();
  const { data: session, status } = useSession();

  if (status === "loading") {
    return <Skeleton className="size-8 rounded-full" />;
  }

  if (session === null) {
    return (
      <Button variant="ghost" size="sm" asChild>
        <Link href="/login">
          <LogInIcon /> Sign in
        </Link>
      </Button>
    );
  }

  const { user } = session;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="rounded-full">
          <Avatar className="size-7">
            <AvatarFallback aria-hidden="true">
              {initials(user.name)}
            </AvatarFallback>
          </Avatar>
          <span className="sr-only">Open account menu</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="flex flex-col gap-1">
          <span className="flex items-center justify-between gap-2">
            <span className="truncate">{user.name ?? user.email}</span>
            <Badge variant="secondary" className="shrink-0">
              {ROLE_LABELS[user.role]}
            </Badge>
          </span>
          <span className="truncate text-xs font-normal text-muted-foreground">
            {user.email}
          </span>
          {user.instituteName !== null && (
            <span className="truncate text-xs font-normal text-muted-foreground">
              {user.instituteName}
            </span>
          )}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem asChild>
            <Link href="/change-password">
              <KeyRoundIcon /> Change password
            </Link>
          </DropdownMenuItem>
          {/* TODO(stage-C): PIN lock for shared devices (sync-decision §7). */}
          <DropdownMenuItem disabled>
            <LockIcon /> Lock with PIN
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            // next-auth/react signOut POSTs /api/v1/auth/signout (basePath
            // from SessionProvider); the server signOut event revokes the
            // sessions row and records login_history 'logout'.
            void signOut({ redirect: false }).then(() => {
              router.replace("/login");
              router.refresh();
            });
          }}
        >
          <LogOutIcon /> Log out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
