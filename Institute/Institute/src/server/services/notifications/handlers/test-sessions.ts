import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";
import { registerEventHandler } from "@/server/services/notifications/registry";

/**
 * Test-sessions event contribution (08 §8): `test-sessions.test.scheduled` —
 * emitted by the session service when a test lands with a teacher attached;
 * in-app to that teacher ("your Physics test for 9th-A is on the 14th").
 */

const TestScheduledPayload = z.object({
  testId: z.uuid(),
  teacherId: z.uuid(),
  sessionName: z.string().min(1),
  testDate: z.string().refine(isValidCivilDate, "expected 'YYYY-MM-DD'"),
});

registerEventHandler("test-sessions.test.scheduled", {
  payload: TestScheduledPayload,
  channels: ["in_app"],
  templateKey: "test-sessions.test_scheduled",
  category: "test-sessions",
  async resolveRecipients(tx, _instituteId, payload) {
    const teacher = await tx.teacher.findFirst({
      where: { id: payload.teacherId },
      select: { userId: true },
    });
    const userId = teacher?.userId;
    if (typeof userId !== "string" || userId === "") return [];
    return [{ userId }];
  },
  buildContent(payload) {
    return {
      title: "Test scheduled",
      body: "A test in {{session}} was scheduled for {{date}} and assigned to you.",
      params: { session: payload.sessionName, date: payload.testDate },
      data: { url: "/marks", testId: payload.testId },
    };
  },
});
