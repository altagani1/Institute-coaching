import { Suspense } from "react";
import { forbidden, redirect } from "next/navigation";

import { Skeleton } from "@/components/ui/skeleton";
import { getSession } from "@/server/auth/session";

/**
 * Teacher-portal route-group guard (07 §7.2): the `(institute)` layout
 * already enforces the session; this layer adds the ROLE gate — the portal
 * is the teacher's own-data surface, so any other role gets `forbidden()`
 * (matrix row 15: receptionist none; admin oversight happens through the
 * module screens, which show every teacher's data with full read grants —
 * no shadow copy of the portal is needed). `proxy.ts` only redirects
 * optimistically; this is the real check.
 */
async function GuardedPortal({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (session === null || !session.user.id) {
    redirect("/login?next=%2Fportal");
  }
  if (session.user.role !== "teacher") {
    forbidden();
  }
  return <>{children}</>;
}

function PortalFallback() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-10 w-64" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

export default function PortalLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Suspense fallback={<PortalFallback />}>
      <GuardedPortal>{children}</GuardedPortal>
    </Suspense>
  );
}
