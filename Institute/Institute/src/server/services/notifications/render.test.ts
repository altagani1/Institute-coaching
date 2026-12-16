import { describe, expect, it } from "vitest";

import {
  renderMessage,
  substitutePlaceholders,
  type TemplateOverride,
} from "@/server/services/notifications/render";
import type { EventContent } from "@/server/services/notifications/registry";

describe("substitutePlaceholders", () => {
  it("substitutes whitelisted params (with optional whitespace)", () => {
    expect(
      substitutePlaceholders("Hi {{name}}, Rs {{ amount }} due", {
        name: "Ali",
        amount: "1,200",
      }),
    ).toBe("Hi Ali, Rs 1,200 due");
  });

  it("leaves unknown placeholders literal — never interpolates payloads", () => {
    expect(substitutePlaceholders("{{name}} {{evil}}", { name: "Ali" })).toBe(
      "Ali {{evil}}",
    );
  });
});

describe("renderMessage", () => {
  const content: EventContent = {
    title: "Fee reminder",
    body: "In-app body for {{name}}",
    smsText: "SMS for {{name}}, total {{total}}",
    params: { name: "Ali", total: "Rs 1,200" },
  };

  it("defaults: sms channel prefers smsText; others use body", () => {
    const overrides = new Map<string, TemplateOverride>();
    expect(renderMessage(content, "sms", "en", overrides, {}).body).toBe(
      "SMS for Ali, total Rs 1,200",
    );
    expect(renderMessage(content, "in_app", "en", overrides, {}).body).toBe(
      "In-app body for Ali",
    );
  });

  it("institute override wins and gets the same params", () => {
    const overrides = new Map<string, TemplateOverride>([
      ["sms:en", { title: null, body: "CUSTOM {{name}} owes {{total}}" }],
    ]);
    const message = renderMessage(content, "sms", "en", overrides, {});
    expect(message.body).toBe("CUSTOM Ali owes Rs 1,200");
    expect(message.title).toBe("Fee reminder");
  });

  it("falls back to the 'en' override when the locale has none", () => {
    const overrides = new Map<string, TemplateOverride>([
      ["sms:en", { title: "T", body: "EN override {{name}}" }],
    ]);
    expect(renderMessage(content, "sms", "ur", overrides, {}).body).toBe(
      "EN override Ali",
    );
  });

  it("recipient params win over content params (per-guardian grouping)", () => {
    const overrides = new Map<string, TemplateOverride>();
    const message = renderMessage(content, "sms", "en", overrides, {
      params: { name: "Ali, Sara", total: "Rs 2,000" },
    });
    expect(message.body).toBe("SMS for Ali, Sara, total Rs 2,000");
  });
});
