"use client";

import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SessionProvider } from "next-auth/react";
import { ThemeProvider } from "next-themes";
import { NuqsAdapter } from "nuqs/adapters/next/app";

import { ConfirmProvider } from "@/components/confirm";
import { ServiceWorkerManager } from "@/components/service-worker-manager";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { isRetryableCode, type ErrorCode } from "@/lib/errors";
import { SyncProvider } from "@/offline/use-sync";
import { useUiStore } from "@/stores/ui-store";

/**
 * Retry gate per 06 §6.2 / ADR-9: retryable prefixes (`SYNC_`, `RATE_`,
 * `INT_` ≈ 5xx) and plain network failures retry with backoff; terminal
 * codes (`VAL_`, `PERM_`, `AUTH_`, domain codes) never retry. Prefix
 * classification is delegated to the shared taxonomy helper (ADR-9).
 */
function isRetryableError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return isRetryableCode(String(error.code) as ErrorCode);
  }
  // No machine-readable code — treat as a network-level failure (retryable).
  return true;
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000, // 06 §6.2
        retry: (failureCount, error) =>
          failureCount < 3 && isRetryableError(error),
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false, // mutations are never blind-retried (outbox owns replay)
      },
    },
  });
}

export function Providers({ children }: { children: React.ReactNode }) {
  // One client per browser tab; created lazily so the server render never
  // shares cache state across requests.
  const [queryClient] = React.useState(makeQueryClient);

  // ui-store persists with skipHydration; rehydrate after mount so server
  // and first client render agree (static Class-B shell requirement).
  React.useEffect(() => {
    void useUiStore.persist.rehydrate();
  }, []);

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      {/*
        SessionProvider polls /api/v1/auth/session every 4 minutes. This is
        load-bearing, not cosmetic: the poll is the cookie-persisting request
        that executes refresh-token rotation (04 §1.2) — RSC `auth()` calls
        cannot write the rotated cookie back (see
        src/server/auth/rotation-context.ts). 4 min < the 15-min access tier.
      */}
      <SessionProvider
        basePath="/api/v1/auth"
        refetchInterval={4 * 60}
        refetchOnWindowFocus
        refetchWhenOffline={false}
      >
        <QueryClientProvider client={queryClient}>
          {/*
            SyncProvider (stage C) mounts the offline sync engine for
            authenticated tenant sessions only — it self-gates on the session
            (instituteId present, not super_admin/impersonation) and no-ops
            during server rendering, so the static Class-B shells stay
            prerenderable.
          */}
          <SyncProvider>
            {/* SW registration + update toast (05 §6.1): inside SyncProvider
                so the accept flow can flush the outbox before SKIP_WAITING
                and nudge syncNow() after an update reload. */}
            <ServiceWorkerManager />
            {/* nuqs powers URL-held UI state (tabs, filters — 06 §6.3);
                ConfirmProvider backs the imperative useConfirm() dialog. */}
            <NuqsAdapter>
              <TooltipProvider delayDuration={300}>
                <ConfirmProvider>{children}</ConfirmProvider>
              </TooltipProvider>
            </NuqsAdapter>
          </SyncProvider>
          <Toaster richColors position="bottom-right" />
        </QueryClientProvider>
      </SessionProvider>
    </ThemeProvider>
  );
}
