import { childLogger } from "@/server/logger";
import {
  registerSmsDriver,
  type OutboundSms,
  type SmsDriver,
  type SmsSendResult,
} from "@/server/services/notifications/channels/sms/driver";

/**
 * LOG driver — the ONLY SMS driver until a real provider is chosen (09 Open
 * questions #1; standing directive: never install/wire a provider SDK
 * preemptively). Behavior: one structured log line per message in the exact
 * `[SMS:log] to=… len=… segments=… text=…` shape, then accept — deliveries
 * are marked `sent` so the full pipeline (fan-out → queue → deliver → cost
 * accounting → admin log) is exercised end-to-end in dev.
 */

export const LOG_SMS_DRIVER_KEY = "log";

/** Minimal logger seam so unit tests can capture the emitted lines. */
export interface SmsLogSink {
  info(fields: Record<string, unknown>, message: string): void;
}

export function createLogSmsDriver(sink?: SmsLogSink): SmsDriver {
  return {
    key: LOG_SMS_DRIVER_KEY,
    maxBatchSize: 100,
    send(batch: readonly OutboundSms[]): Promise<SmsSendResult[]> {
      const log: SmsLogSink =
        sink ??
        childLogger({ requestId: "sms-log-driver", surface: "sms:log-driver" });
      const results = batch.map((sms): SmsSendResult => {
        log.info(
          {
            deliveryId: sms.deliveryId,
            notificationId: sms.notificationId,
            encoding: sms.encoding,
            segments: sms.segments,
          },
          `[SMS:log] to=${sms.to} len=${sms.body.length} segments=${sms.segments} text=${sms.body}`,
        );
        return {
          deliveryId: sms.deliveryId,
          accepted: true,
          providerMessageId: `log:${sms.deliveryId}`,
        };
      });
      return Promise.resolve(results);
    },
  };
}

registerSmsDriver(createLogSmsDriver());
