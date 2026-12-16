import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/layout/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { PreferencesForm } from "@/features/notifications/components/preferences-form";
import { getOwnNotificationPreferences } from "@/features/notifications/queries";

export const metadata: Metadata = {
  title: "Notification preferences",
};

/**
 * Self-service channel preferences (09 §2.2): static shell + one dynamic
 * Suspense hole that reads the caller's own preference rows (per-user,
 * uncached — 07 §6.3 row 12). Writes go through
 * `setNotificationPreferenceAction` / the push-subscription API.
 */
export default function NotificationPreferencesPage() {
  return (
    <>
      <PageHeader
        title="Notification preferences"
        description="Choose how the system reaches you. In-app is always on."
      />
      <Suspense fallback={<PreferencesSkeleton />}>
        <PreferencesLoader />
      </Suspense>
    </>
  );
}

async function PreferencesLoader() {
  const preferences = await getOwnNotificationPreferences();
  return <PreferencesForm initialPreferences={preferences} />;
}

function PreferencesSkeleton() {
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <Skeleton className="h-20 w-full" />
      <Skeleton className="h-20 w-full" />
      <Skeleton className="h-20 w-full" />
    </div>
  );
}
