import { z } from "zod";

import { registerEventHandler } from "@/server/services/notifications/registry";

/**
 * Marks-module event contribution (08 §8 / 09 §3.1): `marks.result.published`
 * — emitted by `publishResults` in the same transaction as the report-card
 * snapshots. v1 recipients are the SESSION'S TEACHERS in-app (resolved at
 * fan-out from the session's test rows); guardian result SMS is deferred
 * until the SMS provider lands (08 §6.4's per-session toggle will ride this
 * same event — the handler grows a channel, the emitters never change).
 */

const ResultPublishedPayload = z.object({
  testSessionId: z.uuid(),
  sessionName: z.string().min(1),
  studentCount: z.int().min(0),
  republished: z.boolean(),
});

registerEventHandler("marks.result.published", {
  payload: ResultPublishedPayload,
  channels: ["in_app"],
  templateKey: "marks.result_published",
  category: "marks",
  async resolveRecipients(tx, _instituteId, payload) {
    // Teachers of the session = distinct teachers on its live test rows,
    // resolved against CURRENT data (a mid-session reassignment notifies the
    // teacher who now owns the group).
    const tests = await tx.test.findMany({
      where: { testSessionId: payload.testSessionId, teacherId: { not: null } },
      select: { teacher: { select: { userId: true } } },
    });
    const userIds = new Set<string>();
    for (const test of tests) {
      const userId = test.teacher?.userId;
      if (typeof userId === "string" && userId !== "") userIds.add(userId);
    }
    return [...userIds].sort().map((userId) => ({ userId }));
  },
  buildContent(payload) {
    return {
      title: payload.republished ? "Results republished" : "Results published",
      body: payload.republished
        ? "Corrected results of {{session}} are now published ({{count}} students)."
        : "Results of {{session}} are now published ({{count}} students).",
      params: {
        session: payload.sessionName,
        count: String(payload.studentCount),
      },
      data: {
        url: `/test-sessions/${payload.testSessionId}`,
        testSessionId: payload.testSessionId,
      },
    };
  },
});
