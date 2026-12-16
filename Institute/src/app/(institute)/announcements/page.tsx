import type { Metadata } from "next";

import { AnnouncementsScreen } from "@/features/announcements/components/announcements-screen";

export const metadata: Metadata = {
  title: "Announcements",
};

/**
 * /announcements (08 §3): static page composing one client island. The
 * management surface (compose/schedule/publish + reach/read stats) is
 * online-only per 03 §10.2; published announcements read from the Dexie
 * mirror (category R) so teachers — and anyone offline — can still read.
 */
export default function AnnouncementsPage() {
  return <AnnouncementsScreen />;
}
