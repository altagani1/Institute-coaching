import { describe, expect, it } from "vitest";

import {
  resolveEventHandler,
  templateKeyFor,
} from "@/server/services/notifications/registry";

// Importing the barrel registers every module's handlers, exactly as the
// dispatcher does — announcements must be among them (same-PR contract).
import "@/server/services/notifications/handlers";

const ANNOUNCEMENT_ID = "01980000-0000-7000-8000-0000000000aa";

const payload = {
  announcementId: ANNOUNCEMENT_ID,
  title: "PTM Friday",
  body: "Parent–teacher meeting at 10am.",
  sendSms: true,
};

describe("announcements.announcement.published contribution", () => {
  const handler = resolveEventHandler("announcements.announcement.published");

  it("is registered with the announcements category and all three channels", () => {
    expect(handler).toBeDefined();
    expect(handler?.category).toBe("announcements");
    expect(handler?.channels).toEqual(["in_app", "push", "sms"]);
    expect(templateKeyFor(handler!, payload)).toBe("announcements.published");
  });

  it("validates the payload shape (emit-time NTF_INVALID_PAYLOAD gate)", () => {
    expect(handler?.payload.safeParse(payload).success).toBe(true);
    expect(
      handler?.payload.safeParse({ ...payload, announcementId: "nope" })
        .success,
    ).toBe(false);
    expect(
      handler?.payload.safeParse({ ...payload, title: "" }).success,
    ).toBe(false);
  });

  it("builds title/body from the snapshot with an SMS-specific text", () => {
    const content = handler!.buildContent(payload as never, "en");
    expect(content.title).toBe("PTM Friday");
    expect(content.body).toBe("Parent–teacher meeting at 10am.");
    expect(content.smsText).toBe("{{title}}: {{body}}");
    expect(content.params).toEqual({
      title: "PTM Friday",
      body: "Parent–teacher meeting at 10am.",
    });
    expect(content.data).toMatchObject({
      url: `/announcements/${ANNOUNCEMENT_ID}`,
    });
  });
});
