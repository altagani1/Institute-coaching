"use client";

import { CircleDashedIcon, LayersIcon } from "lucide-react";
import Link from "next/link";
import { parseAsStringLiteral, useQueryState } from "nuqs";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePermission } from "@/hooks/use-permission";

import { useHeldCount, useOfflineDb } from "@/features/fees/hooks";

import { CollectTab } from "./collect-tab";
import { DuesTab } from "./dues-tab";

/**
 * /fees — the receptionist's home screen (08 §1.11). COLLECT PAYMENT is the
 * default tab (the highest-frequency action in the product); DUES is the
 * institute-wide invoice index with the defaulters quick filter. Held
 * payments (admin) surface as a quiet attention badge, never a blocking
 * banner — offline collection stays calm by design.
 */

const TABS = ["collect", "dues"] as const;

export function FeesScreen() {
  const db = useOfflineDb();
  const canApprove = usePermission("fees:approve");
  const canEditStructures = usePermission("fees:update");
  const heldCount = useHeldCount(db);

  const [tab, setTab] = useQueryState(
    "tab",
    parseAsStringLiteral(TABS).withDefault("collect"),
  );

  return (
    <>
      <PageHeader
        title="Fees"
        description="Collect payments, track dues, print receipts — all of it works offline."
        actions={
          <>
            {canApprove ? (
              <Button asChild variant="outline" size="sm">
                <Link href="/fees/held">
                  <CircleDashedIcon />
                  Held
                  {heldCount !== undefined && heldCount > 0 ? (
                    <Badge
                      variant="secondary"
                      className="bg-status-held/15 text-status-held"
                    >
                      {heldCount}
                    </Badge>
                  ) : null}
                </Link>
              </Button>
            ) : null}
            {canEditStructures ? (
              <Button asChild variant="outline" size="sm">
                <Link href="/fees/structures">
                  <LayersIcon />
                  Structures
                </Link>
              </Button>
            ) : null}
          </>
        }
      />
      {db === null ? (
        <PageSkeleton table tableRows={8} />
      ) : (
        <Tabs
          value={tab}
          onValueChange={(value) => void setTab(value as (typeof TABS)[number])}
        >
          <TabsList>
            <TabsTrigger value="collect">Collect payment</TabsTrigger>
            <TabsTrigger value="dues">Dues</TabsTrigger>
          </TabsList>
          <TabsContent value="collect" className="mt-4">
            <CollectTab db={db} />
          </TabsContent>
          <TabsContent value="dues" className="mt-4">
            <DuesTab db={db} />
          </TabsContent>
        </Tabs>
      )}
    </>
  );
}
