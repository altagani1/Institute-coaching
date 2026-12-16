import type { Metadata } from "next";

import { AnnouncementDetailScreen } from "@/features/announcements/components/announcement-detail-screen";

export const metadata: Metadata = {
  title: "Announcement",
};

/**
 * /announcements/[announcementId] (08 §3.3 row detail): per-channel delivery
 * stats from 09's notification snapshots + the read list. Online-only reads
 * (category O data) behind a client island; the param is the only
 * request-time input.
 */
export default async function AnnouncementDetailPage({
  params,
}: {
  params: Promise<{ announcementId: string }>;
}) {
  const { announcementId } = await params;
  return <AnnouncementDetailScreen announcementId={announcementId} />;
}
