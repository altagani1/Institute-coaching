import { createRoute } from "@/server/http/create-route";
import {
  DeliverSmsJobBodySchema,
  deliverSmsBatch,
} from "@/server/services/notifications/channels/sms/deliver";

/**
 * `POST /api/v1/jobs/deliver-sms` — QStash-delivered work (09 §5.2 row 2),
 * `Upstash-Signature` over the raw body. The worker body is the SAME
 * `deliverSmsBatch` the dispatcher runs inline when QStash is unconfigured
 * (dev): status-CAS claim → quiet-hours/quota/balance gates → env-selected
 * DRIVER (`SMS_DRIVER`; only `log` ships today) → delivery rows + usage
 * counters. Non-2xx triggers the QStash retry; duplicates collapse on the
 * claim CAS + `uq_notification_deliveries_notification_id_attempt_no`.
 */
export const maxDuration = 60;

export const POST = createRoute({
  auth: "qstash-signature",
  body: DeliverSmsJobBodySchema,
  handler: async ({ body, requestId }) =>
    deliverSmsBatch(body.instituteId, body.notificationIds, { requestId }),
});
