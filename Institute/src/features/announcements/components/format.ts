import type {
  AnnouncementStatusValue,
} from "@/features/announcements/schemas";

/** Shared display helpers for the announcements screens (client-safe). */

const INSTANT_FORMAT = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

/** ISO instant → "Jul 27, 2026, 9:00 AM" in the viewer's zone. */
export function formatInstant(iso: string | null): string {
  if (iso === null) return "—";
  return INSTANT_FORMAT.format(new Date(iso));
}

/**
 * Badge tone per lifecycle state, over the semantic `--status-*` tokens
 * (06 §3.2 — no raw palette colors in components).
 */
export const ANNOUNCEMENT_STATUS_CLASS: Record<AnnouncementStatusValue, string> =
  {
    draft: "",
    scheduled: "bg-status-held/15 text-status-held",
    published: "bg-status-paid/15 text-status-paid",
    expired: "text-muted-foreground",
    cancelled: "text-muted-foreground line-through",
  };
