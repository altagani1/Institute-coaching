import type { Metadata } from "next";
import Link from "next/link";
import { SlidersHorizontalIcon } from "lucide-react";

import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { InboxScreen } from "@/features/notifications/components/inbox-screen";

export const metadata: Metadata = {
  title: "Notifications",
};

/**
 * Own-inbox page (09 §4.1): a static shell composing one client island —
 * the feed reads `GET /api/v1/notifications` via React Query (cursor
 * pagination), so the page itself touches no session data and prerenders
 * under `cacheComponents`. Per-user rows are deliberately uncached.
 */
export default function NotificationsPage() {
  return (
    <>
      <PageHeader
        title="Notifications"
        description="Everything the system sent you, newest first."
        actions={
          <Button asChild variant="outline" size="sm" className="gap-1.5">
            <Link href="/notifications/preferences">
              <SlidersHorizontalIcon className="size-3.5" />
              Preferences
            </Link>
          </Button>
        }
      />
      <InboxScreen />
    </>
  );
}
