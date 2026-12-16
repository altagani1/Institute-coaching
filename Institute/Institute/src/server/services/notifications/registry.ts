import type { Prisma } from "@prisma/client";
import type { z } from "zod";

import type { TenantTransaction } from "@/server/db/rls";

/**
 * Event-handler CONTRIBUTION registry (09 §3/§3.1) — the notifications-side
 * mirror of the sync engine's master-tables registry: producing modules never
 * touch channels, templates or providers; they contribute ONE handler per
 * `event_type` describing recipients + content, and the dispatcher owns
 * everything else (claiming, rendering, preferences, quotas, retries).
 *
 * ## How module agents contribute (the module-kit contract)
 *
 * Each module ships a contribution file next to this one —
 * `src/server/services/notifications/handlers/<module>.ts` — that calls
 * {@link registerEventHandler} once per event type it emits, then adds ONE
 * side-effect import line for that file to
 * `src/server/services/notifications/handlers/index.ts` (the only
 * shared-file touch; trivially mergeable). Never re-register another
 * module's event type — duplicates throw at import time.
 *
 * The dispatcher resolves handlers through the handlers barrel, so
 * registration is guaranteed before any fan-out. An event whose type has no
 * handler is POISON (terminal → `dead` on first attempt, 09 §6) — emitting
 * an event type is a contract to register its handler in the same PR.
 */

export type NotificationChannelKey = "in_app" | "sms" | "push";

/**
 * One concrete recipient resolved at FAN-OUT time (09 §3.1: recipient
 * resolution happens against current data, not emit-time snapshots).
 */
export interface EventRecipient {
  /** `users.id` — the in_app / push target. Set for staff recipients. */
  userId?: string;
  /**
   * Guardian SMS target: E.164 phone snapshot (decrypted at fan-out, stored
   * on the notification row as evidence per 09 §2.2). Requires
   * {@link guardianId}.
   */
  guardianPhone?: string;
  /** `guardians.id` — `notifications.recipient_id` for guardian rows. */
  guardianId?: string;
  /**
   * Narrow the handler's default channels for THIS recipient (subset).
   * Omitted = all handler channels the recipient can physically receive.
   */
  channels?: readonly NotificationChannelKey[];
  /** Template locale for this recipient ('en' | 'ur'); default institute's. */
  locale?: string;
  /**
   * Recipient-specific `{{placeholder}}` values merged OVER the content's
   * params at render time (e.g. the multi-child fee-reminder enumeration
   * computed per guardian phone).
   */
  params?: Readonly<Record<string, string>>;
  /**
   * Collapse key: recipients sharing a `dedupeScope` across EVENTS produce
   * one notification per channel (e.g. `p:<phoneHash>` groups sibling fee
   * reminders to one SMS per guardian phone — 09 §5.2). Defaults to the
   * recipient identity (`u:<userId>` / `g:<guardianId>`).
   */
  dedupeScope?: string;
}

/** Rendered default content — system templates live in code (02 §10). */
export interface EventContent {
  /** in_app/push title. */
  title: string;
  /** in_app/push body; also the SMS body unless {@link smsText} is set. */
  body: string;
  /** SMS-specific body (kept short; segment-counted at delivery). */
  smsText?: string;
  /**
   * `{{placeholder}}` values — the whitelist for per-institute
   * `notification_templates` overrides (render.ts substitutes ONLY these).
   */
  params?: Readonly<Record<string, string>>;
  /** Deep-link payload stored on `notifications.data` (≤2 KB for push). */
  data?: Prisma.InputJsonValue;
}

/** A skip decision from {@link EventHandlerConfig.suppressIf}. */
export type SuppressReason = "expired" | "opt_out";

export interface EventHandlerConfig<P> {
  /** Zod schema — validated at emit time AND again at fan-out (ADR-9). */
  payload: z.ZodType<P>;
  /** Default channels for the event (per-recipient prefs still apply). */
  channels: readonly NotificationChannelKey[];
  /**
   * Template key for rendering + per-institute override lookup. A function
   * for payload-dependent keys (`fees.reminder.<stage>`).
   */
  templateKey: string | ((payload: P) => string);
  /** Preference category (`notification_preferences.category`). */
  category: string;
  /** Audience spec → concrete recipients, against CURRENT data. */
  resolveRecipients(
    tx: TenantTransaction,
    instituteId: string,
    payload: P,
  ): Promise<EventRecipient[]>;
  /** Default content per locale; overrides substitute `params` into theirs. */
  buildContent(payload: P, locale: string): EventContent;
  /**
   * Send-time re-check (09 §5.2 settle-check): return a reason to mark all
   * fan-out rows `skipped` (first-class outcome, never a silent drop) or
   * `null` to proceed.
   */
  suppressIf?(
    tx: TenantTransaction,
    instituteId: string,
    payload: P,
  ): Promise<SuppressReason | null>;
}

/** Type-erased registry entry (payload re-parsed before every use). */
export interface RegisteredEventHandler {
  eventType: string;
  payload: z.ZodType<unknown>;
  channels: readonly NotificationChannelKey[];
  templateKey: string | ((payload: never) => string);
  category: string;
  resolveRecipients(
    tx: TenantTransaction,
    instituteId: string,
    payload: never,
  ): Promise<EventRecipient[]>;
  buildContent(payload: never, locale: string): EventContent;
  suppressIf?(
    tx: TenantTransaction,
    instituteId: string,
    payload: never,
  ): Promise<SuppressReason | null>;
}

const registry = new Map<string, RegisteredEventHandler>();

/**
 * Register the fan-out handler for one `event_type` (ADR-4 name grammar
 * `<module>.<entity>.<past_verb>`). Called once per event type from a
 * module's contribution file. Duplicate = programming error.
 */
export function registerEventHandler<P>(
  eventType: string,
  config: EventHandlerConfig<P>,
): void {
  if (registry.has(eventType)) {
    throw new Error(`Event handler already registered for '${eventType}'`);
  }
  registry.set(eventType, { eventType, ...config });
}

/** Resolve an event type's handler; `undefined` when not contributed. */
export function resolveEventHandler(
  eventType: string,
): RegisteredEventHandler | undefined {
  return registry.get(eventType);
}

/** Registered event types (diagnostics + tests). */
export function registeredEventTypes(): string[] {
  return [...registry.keys()];
}

/** The event's template key for a validated payload. */
export function templateKeyFor(
  handler: RegisteredEventHandler,
  payload: unknown,
): string {
  return typeof handler.templateKey === "function"
    ? handler.templateKey(payload as never)
    : handler.templateKey;
}
