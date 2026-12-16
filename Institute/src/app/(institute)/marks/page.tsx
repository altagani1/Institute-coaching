import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { MarksScreen } from "@/features/marks/components/marks-screen";

export const metadata: Metadata = {
  title: "Marks",
};

/**
 * Marks entry (08 §6.3) — Class B offline shell (06 §2.1): a static
 * prerendered page composing client islands that read the Dexie mirror.
 * `<Suspense>` covers the nuqs `useQueryState` island during prerender.
 */
export default function MarksPage() {
  return (
    <>
      <PageHeader
        title="Marks"
        description="Pick a session and test, then enter marks — Enter moves down, ‘a’ toggles absent."
      />
      <Suspense fallback={<PageSkeleton statCards={0} chartCards={0} table />}>
        <MarksScreen />
      </Suspense>
    </>
  );
}
