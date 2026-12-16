// ─── Event-handler contributions (one side-effect import per module) ────────
// Each module ships `handlers/<module>.ts` calling `registerEventHandler(...)`
// once per event type it emits, and adds exactly ONE import line here (the
// only shared-file touch — trivially mergeable across parallel branches).
// The dispatcher resolves through THIS barrel, so registration is guaranteed
// before any fan-out. See `registry.ts` for the contribution contract.

import "@/server/services/notifications/handlers/announcements";
import "@/server/services/notifications/handlers/expenses";
import "@/server/services/notifications/handlers/fees";
import "@/server/services/notifications/handlers/marks";
import "@/server/services/notifications/handlers/students";
import "@/server/services/notifications/handlers/test-sessions";

export {
  registerEventHandler,
  registeredEventTypes,
  resolveEventHandler,
} from "@/server/services/notifications/registry";
export type {
  EventContent,
  EventHandlerConfig,
  EventRecipient,
  NotificationChannelKey,
} from "@/server/services/notifications/registry";
