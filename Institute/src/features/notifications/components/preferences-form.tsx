"use client";

import * as React from "react";
import {
  BellIcon,
  BellRingIcon,
  MessageSquareTextIcon,
} from "lucide-react";
import { toast } from "sonner";

import { clientEnv } from "@/lib/env";
import { AppError, type ErrorEnvelope } from "@/lib/errors";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { setNotificationPreferenceAction } from "@/features/notifications/actions";
import type { PreferenceDto } from "@/features/notifications/schemas";

/**
 * Self-service notification preferences (09 §2.2 `notification_preferences`;
 * absence of a row = default-on):
 *
 * - **In-app** is the system's canonical channel — always on, rendered as a
 *   disabled control so the guarantee is visible, not hidden.
 * - **SMS** is a per-user opt-out row (`channel='sms', category='all'`).
 * - **Push** is device-scoped: the toggle drives THIS browser's
 *   `PushManager` subscription + `POST/DELETE /api/v1/push-subscriptions`
 *   (09 §4.2 lifecycle). Permission is requested only on explicit toggle —
 *   never on load (06 §8.4).
 *
 * PUSH SEAM (Stage H): the Serwist service worker — including its `push` /
 * `notificationclick` display handlers — ships in Stage H (09 §4.2). Until
 * then no SW registration exists, so the toggle degrades to a disabled
 * "activates in a later stage" state; once the SW ships, subscribing here
 * starts delivering with zero changes to this form or the engine. The same
 * disabled degrade covers a missing `NEXT_PUBLIC_VAPID_PUBLIC_KEY` (dev).
 */

type PushState =
  | { kind: "checking" }
  | { kind: "unsupported" }
  | { kind: "no_vapid" }
  | { kind: "no_sw" }
  | { kind: "denied" }
  | { kind: "ready"; subscribed: boolean };

function pushExplanation(state: PushState): string {
  switch (state.kind) {
    case "checking":
      return "Checking this browser's push support…";
    case "unsupported":
      return "This browser does not support web push.";
    case "no_vapid":
      return "Push is not configured on this server (no VAPID key set).";
    case "no_sw":
      return "Push activates once the app's service worker ships in a later stage — nothing to do here yet.";
    case "denied":
      return "Notifications are blocked for this site — allow them in your browser settings, then try again.";
    case "ready":
      return state.subscribed
        ? "Enabled on this device. Notification display arrives with the app's service worker if it has not shipped yet."
        : "Get browser notifications on this device for admin alerts and announcements.";
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

async function pushSubscriptionRequest(
  method: "POST" | "DELETE",
  body: unknown,
): Promise<void> {
  const response = await fetch("/api/v1/push-subscriptions", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => undefined)) as
      | ErrorEnvelope
      | undefined;
    throw new AppError(
      payload?.error.code ?? "INT_NETWORK",
      payload?.error.message ?? "The request failed — check your connection.",
      response.status,
    );
  }
}

export function PreferencesForm({
  initialPreferences,
}: {
  initialPreferences: PreferenceDto[];
}) {
  /* ----------------------------- SMS opt-out ---------------------------- */

  const initialSmsOptedOut = initialPreferences.some(
    (preference) =>
      preference.channel === "sms" &&
      preference.category === "all" &&
      preference.optedOut,
  );
  const [smsEnabled, setSmsEnabled] = React.useState(!initialSmsOptedOut);
  const [smsSaving, setSmsSaving] = React.useState(false);

  const toggleSms = async (enabled: boolean): Promise<void> => {
    setSmsEnabled(enabled); // optimistic — a toggle must feel instant
    setSmsSaving(true);
    const result = await setNotificationPreferenceAction({
      channel: "sms",
      category: "all",
      optedOut: !enabled,
    });
    setSmsSaving(false);
    if (!result.ok) {
      setSmsEnabled(!enabled); // revert
      toast.error("Could not save your preference", {
        description: result.error.error.code,
      });
    }
  };

  /* ------------------------------ Web push ------------------------------ */

  const vapidPublicKey = clientEnv.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const [push, setPush] = React.useState<PushState>({ kind: "checking" });
  const [pushBusy, setPushBusy] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      const supported =
        "serviceWorker" in navigator &&
        "PushManager" in window &&
        "Notification" in window;
      const next: PushState = !supported
        ? { kind: "unsupported" }
        : vapidPublicKey === undefined
          ? { kind: "no_vapid" }
          : Notification.permission === "denied"
            ? { kind: "denied" }
            : await (async (): Promise<PushState> => {
                const registration =
                  await navigator.serviceWorker.getRegistration();
                if (registration === undefined) return { kind: "no_sw" };
                const subscription =
                  await registration.pushManager.getSubscription();
                return { kind: "ready", subscribed: subscription !== null };
              })();
      if (!cancelled) setPush(next);
    })().catch(() => {
      if (!cancelled) setPush({ kind: "unsupported" });
    });
    return () => {
      cancelled = true;
    };
  }, [vapidPublicKey]);

  const togglePush = async (enabled: boolean): Promise<void> => {
    if (push.kind !== "ready" || vapidPublicKey === undefined) return;
    setPushBusy(true);
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration === undefined) {
        setPush({ kind: "no_sw" });
        return;
      }
      if (enabled) {
        // Explicit-gesture permission request (09 §4.2 — never on load).
        const permission = await Notification.requestPermission();
        if (permission !== "granted") {
          setPush(
            permission === "denied"
              ? { kind: "denied" }
              : { kind: "ready", subscribed: false },
          );
          return;
        }
        const subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
        const json = subscription.toJSON();
        if (
          json.endpoint === undefined ||
          json.keys?.["p256dh"] === undefined ||
          json.keys["auth"] === undefined
        ) {
          throw new AppError(
            "NTF_SUBSCRIPTION_GONE",
            "The browser returned an incomplete push subscription.",
            500,
          );
        }
        await pushSubscriptionRequest("POST", {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys["p256dh"], auth: json.keys["auth"] },
          userAgent: navigator.userAgent,
        });
        setPush({ kind: "ready", subscribed: true });
        toast.success("Push enabled on this device");
      } else {
        const subscription = await registration.pushManager.getSubscription();
        if (subscription !== null) {
          const endpoint = subscription.endpoint;
          await subscription.unsubscribe();
          await pushSubscriptionRequest("DELETE", { endpoint });
        }
        setPush({ kind: "ready", subscribed: false });
      }
    } catch {
      toast.error("Could not update push notifications", {
        description: "Check your connection and try again.",
      });
    } finally {
      setPushBusy(false);
    }
  };

  /* -------------------------------- Render ------------------------------ */

  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <PreferenceRow
        icon={<BellIcon className="size-4" />}
        title="In-app"
        description="The bell and inbox — always on, so nothing the system sends you can be missed."
        control={
          <Switch checked disabled aria-label="In-app notifications (always on)" />
        }
      />
      <PreferenceRow
        icon={<MessageSquareTextIcon className="size-4" />}
        title="SMS"
        description="Text messages to your staff phone number, where a message applies to you."
        control={
          <Switch
            checked={smsEnabled}
            disabled={smsSaving}
            onCheckedChange={(checked) => void toggleSms(checked)}
            aria-label="SMS notifications"
          />
        }
      />
      <PreferenceRow
        icon={<BellRingIcon className="size-4" />}
        title="Push"
        description={pushExplanation(push)}
        control={
          <Switch
            checked={push.kind === "ready" && push.subscribed}
            disabled={push.kind !== "ready" || pushBusy}
            onCheckedChange={(checked) => void togglePush(checked)}
            aria-label="Push notifications on this device"
          />
        }
      />
      <p className="px-1 text-xs text-muted-foreground">
        Turning a channel off never hides anything here — the inbox always
        keeps your full history.
      </p>
    </div>
  );
}

function PreferenceRow({
  icon,
  title,
  description,
  control,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  control: React.ReactNode;
}) {
  const id = React.useId();
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border p-4">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
          {icon}
        </span>
        <div className="flex flex-col gap-0.5">
          <Label htmlFor={id} className="text-sm font-medium">
            {title}
          </Label>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
      <div id={id} className="shrink-0">
        {control}
      </div>
    </div>
  );
}
