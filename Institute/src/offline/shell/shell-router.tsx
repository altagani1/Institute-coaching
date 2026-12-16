"use client";

import * as React from "react";

import { AppShell } from "@/components/layout/app-shell";
import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { openOfflineDb } from "@/offline/db";
import { readLastScope, type LastScope } from "@/offline/last-scope";
import { useLiveData } from "@/offline/read";
import { getOfflineSession, type SessionSnapshot } from "@/offline/session-cache";
import { getSyncClient } from "@/offline/sync-client";
import {
  SyncScopeProvider,
  useSyncContext,
  type SyncContextValue,
} from "@/offline/use-sync";
import { OfflineExplainer } from "@/offline/shell/offline-explainer";
import {
  matchShellRoute,
  normalizePathname,
  SHELL_ROUTES,
  type ShellRouteMatch,
  type ShellScreenComponent,
} from "@/offline/shell/route-map";

/**
 * The offline shell's client router (05 §1.4): the SW serves the precached
 * `/shell` document for offline navigations, so the browser URL is the REAL
 * app path while the Next router hydrated the `/shell` route — `useParams`
 * and `usePathname` are useless here. This component therefore reads
 * `location.pathname` after mount and renders the matching offline screen
 * from the hand-maintained route map, inside the same `<AppShell>` chrome
 * the online app uses.
 *
 * Scope resolution without a server session (next-auth's fetch fails
 * offline): `last-scope` (localStorage, written by SyncProvider) names the
 * Dexie database; the `session_cache` snapshot inside it authorizes offline
 * use per 05 §7 (role for chrome + permission gates; grace/capture-only is
 * enforced by the engine and `enqueueMutation` as usual). No snapshot →
 * calm sign-in explainer, never an error screen.
 */

const subscribeNever = (): (() => void) => () => undefined;
const getBrowserPathname = (): string =>
  normalizePathname(window.location.pathname);
const getServerPathname = (): null => null;

export function ShellRouter() {
  // location/localStorage are browser-only; the prerendered document shows
  // the skeleton until hydration resolves the real pathname (the URL never
  // changes while the shell document is alive — the SW serves a fresh
  // document per navigation, so no subscription is needed).
  const pathname = React.useSyncExternalStore(
    subscribeNever,
    getBrowserPathname,
    getServerPathname,
  );

  if (pathname === null) return <ShellBootSkeleton />;
  return <ShellScope pathname={pathname} />;
}

/* -------------------------------------------------------------------------- *
 * Scope: reuse the online engine when mounted, else open from last-scope
 * -------------------------------------------------------------------------- */

function ShellScope({ pathname }: { pathname: string }) {
  const outer = useSyncContext();
  const [scope] = React.useState<LastScope | undefined>(readLastScope);

  // Only create an engine when the root SyncProvider has none (offline boot:
  // its session fetch failed). openOfflineDb/getSyncClient are per-name
  // singletons, so an online visit resolves to the SAME instances.
  const own = React.useMemo<SyncContextValue | null>(() => {
    if (outer !== null || scope === undefined) return null;
    const db = openOfflineDb({
      instituteId: scope.instituteId,
      userId: scope.userId,
    });
    return { db, client: getSyncClient(db) };
  }, [outer, scope]);

  React.useEffect(() => {
    if (own === null) return;
    let cancelled = false;
    void own.client
      .hydrate()
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) own.client.start();
      });
    return () => {
      cancelled = true;
      own.client.stop();
    };
  }, [own]);

  const value = outer ?? own;
  if (value === null) {
    return (
      <main className="flex min-h-svh flex-col">
        <OfflineExplainer variant="signed-out" />
      </main>
    );
  }
  return (
    <SyncScopeProvider value={value}>
      <ShellChrome
        pathname={pathname}
        instituteName={scope?.instituteName ?? null}
      />
    </SyncScopeProvider>
  );
}

/* -------------------------------------------------------------------------- *
 * Chrome: AppShell from the offline session snapshot
 * -------------------------------------------------------------------------- */

function ShellChrome({
  pathname,
  instituteName,
}: {
  pathname: string;
  instituteName: string | null;
}) {
  const ctx = useSyncContext();
  const session = useLiveData<SessionSnapshot | null>(
    async () =>
      ctx === null ? null : ((await getOfflineSession(ctx.db)) ?? null),
    [ctx?.db.name],
  );

  if (session === undefined) return <ShellBootSkeleton />;
  if (session === null) {
    return (
      <main className="flex min-h-svh flex-col">
        <OfflineExplainer variant="signed-out" />
      </main>
    );
  }
  return (
    <AppShell role={session.role} instituteName={instituteName}>
      <ShellScreen pathname={pathname} />
    </AppShell>
  );
}

/* -------------------------------------------------------------------------- *
 * Screen: route-map match → lazy feature screen
 * -------------------------------------------------------------------------- */

// One lazy component per route entry, created at MODULE scope (never during
// render — react-hooks/static-components): React.lazy defers the dynamic
// import until first render, so this map costs nothing until a screen shows.
const LAZY_SCREENS: ReadonlyMap<
  string,
  React.LazyExoticComponent<ShellScreenComponent>
> = new Map(
  SHELL_ROUTES.map((entry) => [
    entry.pattern,
    React.lazy(async () => ({ default: await entry.load() })),
  ]),
);

function ShellScreen({ pathname }: { pathname: string }) {
  const match = React.useMemo<ShellRouteMatch | null>(
    () => matchShellRoute(pathname),
    [pathname],
  );

  const Screen =
    match === null ? undefined : LAZY_SCREENS.get(match.entry.pattern);
  if (match === null || Screen === undefined) {
    return <OfflineExplainer variant="unmapped" />;
  }
  return (
    <>
      {match.entry.title !== undefined ? (
        <PageHeader
          title={match.entry.title}
          description={match.entry.description}
        />
      ) : null}
      <ShellScreenBoundary>
        <React.Suspense fallback={<PageSkeleton table />}>
          {/* eslint-disable-next-line react-hooks/static-components --
              identity IS static: LAZY_SCREENS is a module-scope map built
              once; render only LOOKS UP the pre-created lazy component. */}
          <Screen params={match.params} />
        </React.Suspense>
      </ShellScreenBoundary>
    </>
  );
}

/* -------------------------------------------------------------------------- *
 * Failure containment
 * -------------------------------------------------------------------------- */

interface BoundaryState {
  failed: boolean;
}

/**
 * A screen chunk can be missing from the runtime cache when the device went
 * offline before the post-registration warmup finished (warmup.ts). Contain
 * the load failure to a calm explainer instead of a dead document.
 */
class ShellScreenBoundary extends React.Component<
  { children: React.ReactNode },
  BoundaryState
> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return <OfflineExplainer variant="unmapped" />;
    return this.props.children;
  }
}

function ShellBootSkeleton() {
  return (
    <div className="flex min-h-svh gap-4 p-4">
      <Skeleton className="hidden h-full w-60 md:block" />
      <div className="flex flex-1 flex-col gap-4">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    </div>
  );
}

/** Lazy screens receive the captured params (route-map contract). */
export type { ShellScreenComponent };
