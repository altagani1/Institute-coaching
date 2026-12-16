"use client";

import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { useQueryState } from "nuqs";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

/**
 * Detail-page frame: header (back affordance, title, status badge, actions)
 * plus tabbed sections held in the URL as `?tab=` via nuqs (06 §6.3: URL is
 * the state container for anything shareable/back-button-worthy — works
 * offline on Class-B routes because it is client-side routing).
 */

export interface DetailTab {
  value: string;
  label: string;
  content: React.ReactNode;
  /** Permission-gate: hidden tabs are also unreachable via `?tab=`. */
  hidden?: boolean;
}

export function DetailShell({
  title,
  subtitle,
  status,
  actions,
  backHref,
  tabs,
  children,
  className,
}: {
  title: string;
  subtitle?: string;
  /** Status badge slot (e.g. `<StatusBadge status="overdue" />`). */
  status?: React.ReactNode;
  actions?: React.ReactNode;
  backHref?: React.ComponentProps<typeof Link>["href"];
  /** Tabbed sections; the first visible tab is the default. */
  tabs?: readonly DetailTab[];
  /** Rendered above the tabs (summary cards, InfoGrid). */
  children?: React.ReactNode;
  className?: string;
}) {
  const visibleTabs = React.useMemo(
    () => (tabs ?? []).filter((tab) => tab.hidden !== true),
    [tabs],
  );
  const defaultTab = visibleTabs[0]?.value ?? "";
  const [tabParam, setTabParam] = useQueryState("tab", {
    defaultValue: defaultTab,
  });
  const activeTab = visibleTabs.some((tab) => tab.value === tabParam)
    ? tabParam
    : defaultTab;

  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          {backHref !== undefined ? (
            <Button asChild variant="ghost" size="icon-sm" className="mt-0.5">
              <Link href={backHref} aria-label="Back">
                <ArrowLeftIcon />
              </Link>
            </Button>
          ) : null}
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-xl font-semibold tracking-tight">
                {title}
              </h1>
              {status}
            </div>
            {subtitle !== undefined ? (
              <p className="text-sm text-muted-foreground">{subtitle}</p>
            ) : null}
          </div>
        </div>
        {actions !== undefined ? (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        ) : null}
      </div>

      {children}

      {visibleTabs.length > 0 ? (
        <Tabs
          value={activeTab}
          onValueChange={(value) => void setTabParam(value)}
        >
          <TabsList>
            {visibleTabs.map((tab) => (
              <TabsTrigger key={tab.value} value={tab.value}>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {visibleTabs.map((tab) => (
            <TabsContent key={tab.value} value={tab.value} className="mt-4">
              {tab.content}
            </TabsContent>
          ))}
        </Tabs>
      ) : null}
    </div>
  );
}
