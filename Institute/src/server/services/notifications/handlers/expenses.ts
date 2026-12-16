import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";
import { formatPKR } from "@/lib/money";
import { paisaFromJSON } from "@/lib/money";
import { resolveRoleUsers } from "@/server/services/notifications/recipients";
import { registerEventHandler } from "@/server/services/notifications/registry";

/**
 * Expenses-module event contributions: the monthly-close digest
 * (`expenses.period.closed`, emitted by `billing-periods.ts` — one event per
 * closed month, admin in-app).
 */

const PeriodClosedPayload = z.object({
  period: z.string().refine(isValidCivilDate, "expected 'YYYY-MM-DD'"),
  netPaisa: z.string().regex(/^-?\d+$/),
});

registerEventHandler("expenses.period.closed", {
  payload: PeriodClosedPayload,
  channels: ["in_app"],
  templateKey: "expenses.period_closed",
  category: "expenses",
  resolveRecipients: (tx) => resolveRoleUsers(tx, ["admin"]),
  buildContent(payload) {
    return {
      title: "Monthly books closed",
      body: `The books of {{month}} are closed. Net result: {{net}}.`,
      params: {
        month: payload.period.slice(0, 7),
        net: formatPKR(paisaFromJSON(payload.netPaisa)),
      },
      data: { url: "/expenses", period: payload.period },
    };
  },
});
