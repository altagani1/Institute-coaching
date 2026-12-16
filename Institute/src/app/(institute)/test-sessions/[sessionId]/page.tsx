import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Button } from "@/components/ui/button";

import { SessionRoute } from "./session-route";

export const metadata: Metadata = {
  title: "Test session",
};

/**
 * Session detail (08 §5.2) — Class-B offline shell: the page reads NO
 * params; the client island resolves `sessionId` from the URL so the shell
 * stays fully static and the matrix renders from the Dexie mirror offline.
 */
export default function TestSessionDetailPage() {
  return (
    <>
      <PageHeader
        title="Test session"
        description="Tests per class, marks-entry progress, and publication."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/test-sessions">All sessions</Link>
          </Button>
        }
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <SessionRoute />
      </Suspense>
    </>
  );
}
