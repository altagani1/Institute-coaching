import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  registeredEventTypes,
  registerEventHandler,
  resolveEventHandler,
  templateKeyFor,
} from "@/server/services/notifications/registry";

// The contribution barrel — importing it registers every module's handlers,
// exactly as the dispatcher does.
import "@/server/services/notifications/handlers";

describe("event registry contributions", () => {
  it("the handlers barrel registers the Stage-F event catalog", () => {
    const types = registeredEventTypes();
    expect(types).toEqual(
      expect.arrayContaining([
        "fees.invoice.generated",
        "fees.period.close_blocked",
        "fees.reminder.triggered",
        "expenses.period.closed",
        "students.birthday_digest.compiled",
      ]),
    );
  });

  it("duplicate registration throws at import time (programming error)", () => {
    expect(() =>
      registerEventHandler("fees.invoice.generated", {
        payload: z.object({}),
        channels: ["in_app"],
        templateKey: "dup",
        category: "fees",
        resolveRecipients: () => Promise.resolve([]),
        buildContent: () => ({ title: "t", body: "b" }),
      }),
    ).toThrow(/already registered/);
  });

  it("unknown event types resolve to undefined (dispatcher poison path)", () => {
    expect(resolveEventHandler("nope.not.registered")).toBeUndefined();
  });

  it("payload schemas validate at the boundary (fees.reminder.triggered)", () => {
    const handler = resolveEventHandler("fees.reminder.triggered");
    expect(handler).toBeDefined();
    const good = handler?.payload.safeParse({
      stage: -3,
      invoiceId: "01980000-0000-7000-8000-000000000001",
      studentId: "01980000-0000-7000-8000-000000000002",
      amountDuePaisa: "120000",
      dueDate: "2026-08-10",
      isFinalStage: false,
    });
    expect(good?.success).toBe(true);
    const bad = handler?.payload.safeParse({ stage: "-3" });
    expect(bad?.success).toBe(false);
  });

  it("payload-dependent template keys: fees.reminder.<stage>", () => {
    const handler = resolveEventHandler("fees.reminder.triggered");
    expect(handler).toBeDefined();
    if (handler === undefined) return;
    const payload = handler.payload.parse({
      stage: 7,
      invoiceId: "01980000-0000-7000-8000-000000000001",
      studentId: "01980000-0000-7000-8000-000000000002",
      amountDuePaisa: "50000",
      dueDate: "2026-07-20",
    });
    expect(templateKeyFor(handler, payload)).toBe("fees.reminder.7");
  });

  it("static template keys resolve unchanged", () => {
    const handler = resolveEventHandler("students.birthday_digest.compiled");
    expect(handler).toBeDefined();
    if (handler === undefined) return;
    expect(templateKeyFor(handler, {})).toBe("students.birthday_digest");
  });

  it("default channels are declared per event", () => {
    expect(resolveEventHandler("fees.invoice.generated")?.channels).toEqual([
      "in_app",
    ]);
    expect(resolveEventHandler("fees.reminder.triggered")?.channels).toEqual([
      "sms",
      "in_app",
    ]);
  });

  it("buildContent renders locale-aware defaults with param whitelists", () => {
    const handler = resolveEventHandler("fees.reminder.triggered");
    expect(handler).toBeDefined();
    if (handler === undefined) return;
    const payload = handler.payload.parse({
      stage: 0,
      invoiceId: "01980000-0000-7000-8000-000000000001",
      studentId: "01980000-0000-7000-8000-000000000002",
      amountDuePaisa: "50000",
      dueDate: "2026-07-27",
    }) as never;
    const en = handler.buildContent(payload, "en");
    expect(en.smsText).toContain("{{children}}");
    expect(en.smsText).toContain("{{total}}");
    const ur = handler.buildContent(payload, "ur");
    expect(ur.smsText).toContain("{{children}}");
    expect(ur.body).not.toBe(en.body);
  });
});
