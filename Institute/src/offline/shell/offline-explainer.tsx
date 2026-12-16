"use client";

import Link from "next/link";
import type { Route } from "next";
import { CloudOffIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

/**
 * The calm offline explainer (05 §1.4): rendered by the shell router for
 * unmapped paths (online-only surfaces — reports, question bank, settings…)
 * and for devices without an offline session. No alarm, no jargon — what
 * happened, what still works, where to go.
 */

const OFFLINE_AREAS: ReadonlyArray<{ href: Route; label: string }> = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/students", label: "Students" },
  { href: "/attendance", label: "Attendance" },
  { href: "/fees", label: "Fees" },
  { href: "/expenses", label: "Expenses" },
  { href: "/marks", label: "Marks" },
  { href: "/portal", label: "My portal" },
];

export function OfflineExplainer({
  variant,
}: {
  /**
   * `unmapped` — the requested page needs a connection;
   * `signed-out` — no offline session snapshot exists on this device.
   */
  variant: "unmapped" | "signed-out";
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CloudOffIcon
            aria-hidden="true"
            className="mb-2 size-6 text-muted-foreground"
          />
          <CardTitle>
            {variant === "signed-out"
              ? "Sign in to work offline"
              : "This page needs a connection"}
          </CardTitle>
          <CardDescription>
            {variant === "signed-out"
              ? "You're offline and this device has no offline session yet. Connect to the internet, sign in once, and your data will be available offline from then on."
              : "You're offline right now. This page will load as soon as the connection returns — meanwhile, everything below keeps working from this device's local data."}
          </CardDescription>
        </CardHeader>
        {variant === "unmapped" ? (
          <CardContent className="flex flex-wrap gap-2">
            {OFFLINE_AREAS.map((area) => (
              <Button key={area.href} asChild variant="outline" size="sm">
                <Link href={area.href}>{area.label}</Link>
              </Button>
            ))}
          </CardContent>
        ) : (
          <CardContent>
            <Button asChild variant="outline" size="sm">
              <Link href="/login">Go to sign in</Link>
            </Button>
          </CardContent>
        )}
      </Card>
    </div>
  );
}
