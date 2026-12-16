import { describe, expect, it } from "vitest";

import {
  decodeInboxCursor,
  encodeInboxCursor,
} from "@/server/services/notifications/inbox";

describe("inbox keyset cursor codec", () => {
  it("round-trips createdAt + id", () => {
    const cursor = {
      createdAt: new Date("2026-07-27T09:30:15.123Z"),
      id: "0197f200-0000-7000-8000-0000000000ab",
    };
    const decoded = decodeInboxCursor(encodeInboxCursor(cursor));
    expect(decoded).not.toBeNull();
    expect(decoded?.createdAt.toISOString()).toBe(
      cursor.createdAt.toISOString(),
    );
    expect(decoded?.id).toBe(cursor.id);
  });

  it("rejects malformed cursors as page one (null), never throws", () => {
    for (const raw of [
      "",
      "garbage",
      "123",
      "123:short",
      ":0197f200-0000-7000-8000-0000000000ab",
      "12a4:0197f200-0000-7000-8000-0000000000ab",
      "1753606215123:0197f200-0000-7000-8000-0000000000ab:extra",
      // 16 digits exceeds the 15-digit epoch-ms budget the regex allows.
      "1234567890123456:0197f200-0000-7000-8000-0000000000ab",
    ]) {
      expect(decodeInboxCursor(raw)).toBeNull();
    }
  });
});
