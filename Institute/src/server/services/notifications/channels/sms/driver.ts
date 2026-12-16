import type { SmsEncoding } from "@/lib/sms-segments";

/**
 * SMS provider DRIVER abstraction (09 §4.3) — the seam a real gateway
 * adapter (Twilio, or a Pakistani aggregator such as Eocean once the owner
 * signs a contract) drops into with ZERO engine changes:
 *
 *   1. create `channels/sms/<provider>.ts` implementing {@link SmsDriver}
 *      (bulk HTTP call in `send`, ≤ `maxBatchSize` messages per call),
 *   2. self-register via {@link registerSmsDriver} at module scope,
 *   3. add its key to the `SMS_DRIVER` env enum (`src/lib/env.ts`) and one
 *      side-effect import next to the log driver's in `deliver.ts`.
 *
 * The engine (dispatcher → deliver-sms path) talks ONLY to this interface:
 * batching, retries, quota/quiet-hour gates, delivery rows and cost
 * accounting all live outside the driver. Delivery-receipt webhooks (DLRs)
 * are a later, provider-specific addition (09 §7) — the LOG driver marks
 * deliveries `sent` and stops there.
 *
 * The ONLY driver that ships today is `log` (SMS provider procurement is
 * deliberately unresolved — 09 Open questions #1). Do not install provider
 * SDKs until the choice lands.
 */

export interface OutboundSms {
  /** Our correlation id for the attempt (client reference for gateways). */
  deliveryId: string;
  notificationId: string;
  /** E.164 destination. */
  to: string;
  /** Fully rendered body — the driver never templates. */
  body: string;
  /** PTA-registered alphanumeric mask, when the institute has one. */
  senderId?: string;
  encoding: SmsEncoding;
  segments: number;
}

export interface SmsSendResult {
  deliveryId: string;
  /** Gateway accepted the message (queued/sent downstream). */
  accepted: boolean;
  /** Gateway message id — the DLR correlator. */
  providerMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Rejections default to retryable unless the driver says terminal. */
  retryable?: boolean;
}

export interface SmsDriver {
  /** `notification_deliveries.provider` value ('log' | 'twilio' | …). */
  readonly key: string;
  /** Bulk API cap per HTTP call — the engine chunks batches to this. */
  readonly maxBatchSize: number;
  /** Send one batch. MUST return one result per input, same `deliveryId`s. */
  send(batch: readonly OutboundSms[]): Promise<SmsSendResult[]>;
}

const drivers = new Map<string, SmsDriver>();

/** Register a driver under its key. Duplicate = programming error. */
export function registerSmsDriver(driver: SmsDriver): void {
  if (drivers.has(driver.key)) {
    throw new Error(`SMS driver already registered for '${driver.key}'`);
  }
  drivers.set(driver.key, driver);
}

/** Resolve the env-selected driver. Unknown key = deployment error. */
export function resolveSmsDriver(key: string): SmsDriver {
  const driver = drivers.get(key);
  if (driver === undefined) {
    throw new Error(
      `No SMS driver registered for '${key}' — check SMS_DRIVER and the ` +
        "side-effect imports in channels/sms/deliver.ts.",
    );
  }
  return driver;
}

/** Registered driver keys (diagnostics + tests). */
export function registeredSmsDrivers(): string[] {
  return [...drivers.keys()];
}
