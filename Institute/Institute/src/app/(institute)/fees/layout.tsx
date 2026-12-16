import { Suspense } from "react";
import { forbidden, redirect } from "next/navigation";

import { PageSkeleton } from "@/components/states/page-skeleton";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/server/auth/session";

/**
 * Fees route-group guard (ADR-5, 12-roadmap §2.5 "forbidden.tsx renders on a
 * direct URL hit"): the `(institute)` layout enforces the session; this layer
 * adds the PERMISSION gate — the whole `/fees` surface requires `fees:read`,
 * which teachers do not hold (matrix row 7). Same pattern as the portal
 * layout: the dynamic session read lives in an async child under `Suspense`
 * so the Class-B pages keep their prerenderable static shells.
 */
async function GuardedFees({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (session === null || !session.user.id) {
    redirect("/login?next=%2Ffees");
  }
  if (!hasPermission(session.user.role, "fees:read")) {
    forbidden();
  }
  return <>{children}</>;
}

export default function FeesLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <GuardedFees>{children}</GuardedFees>
    </Suspense>
  );
}
