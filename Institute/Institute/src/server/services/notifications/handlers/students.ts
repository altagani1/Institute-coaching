import { z } from "zod";

import { formatCivil, isValidCivilDate } from "@/lib/dates";
import { resolveRoleUsers } from "@/server/services/notifications/recipients";
import { registerEventHandler } from "@/server/services/notifications/registry";

/**
 * Students-module event contributions: the birthday digest (09 §3.1
 * `students.birthday_digest.compiled`; 07 §6.3 — students only, teachers
 * have no DOB column). One event per (institute, local date), in-app to
 * admin + receptionist.
 */

export const BirthdayDigestPayload = z.object({
  date: z.string().refine(isValidCivilDate, "expected 'YYYY-MM-DD'"),
  students: z
    .array(z.object({ studentId: z.uuid(), fullName: z.string() }))
    .min(1),
});
export type BirthdayDigestPayloadT = z.infer<typeof BirthdayDigestPayload>;

registerEventHandler("students.birthday_digest.compiled", {
  payload: BirthdayDigestPayload,
  channels: ["in_app"],
  templateKey: "students.birthday_digest",
  category: "students",
  resolveRecipients: (tx) => resolveRoleUsers(tx, ["admin", "receptionist"]),
  buildContent(payload) {
    const names = payload.students.map((s) => s.fullName);
    const shown = names.slice(0, 6).join(", ");
    const more = names.length > 6 ? ` and ${names.length - 6} more` : "";
    return {
      title: `Birthdays today (${payload.students.length})`,
      body: `${formatCivil(payload.date, "medium")}: {{names}}.`,
      params: { names: `${shown}${more}`, count: String(names.length) },
      data: { url: "/students", date: payload.date },
    };
  },
});
