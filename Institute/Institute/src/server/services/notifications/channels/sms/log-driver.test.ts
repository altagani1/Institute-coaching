import { describe, expect, it } from "vitest";

import {
  createLogSmsDriver,
  LOG_SMS_DRIVER_KEY,
} from "@/server/services/notifications/channels/sms/log-driver";
import {
  registeredSmsDrivers,
  resolveSmsDriver,
  type OutboundSms,
} from "@/server/services/notifications/channels/sms/driver";

function sms(overrides: Partial<OutboundSms> = {}): OutboundSms {
  return {
    deliveryId: "01980000-0000-7000-8000-00000000d001",
    notificationId: "01980000-0000-7000-8000-00000000n001",
    to: "+923001234567",
    body: "Fee reminder: Ali Rs 1,200.00. Total due Rs 1,200.00 by 10 Aug 2026.",
    encoding: "gsm7",
    segments: 1,
    ...overrides,
  };
}

describe("LOG SMS driver", () => {
  it("self-registers under 'log' (the env default)", () => {
    expect(registeredSmsDrivers()).toContain(LOG_SMS_DRIVER_KEY);
    expect(resolveSmsDriver("log").key).toBe("log");
  });

  it("unknown driver keys are a deployment error", () => {
    expect(() => resolveSmsDriver("twilio")).toThrow(/No SMS driver/);
  });

  it("accepts every message and marks it sent with a providerMessageId", async () => {
    const lines: string[] = [];
    const driver = createLogSmsDriver({
      info: (_fields, message) => lines.push(message),
    });
    const batch = [
      sms(),
      sms({
        deliveryId: "01980000-0000-7000-8000-00000000d002",
        notificationId: "01980000-0000-7000-8000-00000000n002",
        to: "+923219876543",
        body: "فیس یاد دہانی",
        encoding: "ucs2",
        segments: 1,
      }),
    ];
    const results = await driver.send(batch);
    expect(results).toHaveLength(2);
    for (const [index, result] of results.entries()) {
      expect(result.accepted).toBe(true);
      expect(result.deliveryId).toBe(batch[index]?.deliveryId);
      expect(result.providerMessageId).toBe(`log:${batch[index]?.deliveryId}`);
    }
  });

  it("emits the exact structured line shape: [SMS:log] to=… len=… segments=… text=…", async () => {
    const lines: string[] = [];
    const driver = createLogSmsDriver({
      info: (_fields, message) => lines.push(message),
    });
    const message = sms({ segments: 2, body: "a".repeat(200) });
    await driver.send([message]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `[SMS:log] to=+923001234567 len=200 segments=2 text=${"a".repeat(200)}`,
    );
  });

  it("respects the 09 §8 batch cap declaration", () => {
    expect(createLogSmsDriver().maxBatchSize).toBe(100);
  });
});
