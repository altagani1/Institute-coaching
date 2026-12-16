import type { Hlc } from "@/lib/hlc";

/**
 * Server-side HLC for ONLINE writes to synced tables (02 §0: "server HLC for
 * online writes"). Online Server Actions are serialized by the transaction
 * they run in and never merge against each other, so a plain wall-clock HLC
 * with the reserved `SERVER` device component (the provisioning seed's
 * convention) is sufficient — offline mutations bring their own clamped
 * device HLCs through the rebase handlers.
 */
export const SERVER_HLC_DEVICE_ID = "SERVER";

export function serverHlc(now: Date = new Date()): Hlc {
  return { physical: now.getTime(), logical: 0, deviceId: SERVER_HLC_DEVICE_ID };
}
