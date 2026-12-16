import type { Prisma } from "@prisma/client";

import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import type { TenantTransaction } from "@/server/db/rls";
import { resolveEventHandler } from "@/server/services/notifications/registry";

/**
 * `emitEvent` — the ONLY writer of `outbox_events` (09 §3, binding): every
 * domain service with a notification consequence calls this INSIDE the same
 * Prisma transaction as its business write. A committed payment eventually
 * produces its receipt SMS; a rolled-back one never does. There is no direct
 * "send SMS" call anywhere in business code — the dispatcher
 * (`dispatcher.ts`, minutely cron) owns everything from the event onward.
 *
 * Idempotent on `uq_outbox_events_institute_id_dedupe_key` (`skipDuplicates`):
 * re-runs of an idempotent job, sync replays and duplicate Server Action
 * submissions enqueue nothing new (09 §6 exactly-once-effect chain, link 2).
 *
 * Payload validation (ADR-9 "Zod-validated per event_type at emit time"):
 * when the event type's handler is registered at the CALL SITE's import
 * graph, the payload is parsed and an invalid one throws `NTF_INVALID_PAYLOAD`
 * — aborting the business transaction rather than committing a poison event.
 * Emitters that don't import the handlers barrel still get the fan-out-time
 * parse (dispatcher), where a bad payload dead-letters on first attempt.
 */

export interface EmitEventInput {
  /** ADR-4 event name: `<module>.<entity>.<past_verb>`. */
  eventType: string;
  entityType: string;
  entityId: string;
  /** Snapshot facts (amounts, receipt numbers) — never raw PII phones. */
  payload: Prisma.InputJsonValue;
  /** e.g. `fees.reminder.-3:<invoiceId>` — unique per (institute, key). */
  dedupeKey: string;
  /** Clock override for deterministic jobs/tests; defaults to now. */
  occurredAt?: Date;
}

export async function emitEvent(
  tx: TenantTransaction,
  instituteId: string,
  event: EmitEventInput,
): Promise<void> {
  const handler = resolveEventHandler(event.eventType);
  if (handler !== undefined) {
    const parsed = handler.payload.safeParse(event.payload);
    if (!parsed.success) {
      throw new AppError(
        "NTF_INVALID_PAYLOAD",
        `Payload for '${event.eventType}' failed its schema — refusing to ` +
          "enqueue a poison event.",
        500,
        { details: { eventType: event.eventType }, cause: parsed.error },
      );
    }
  }

  await tx.outboxEvent.createMany({
    data: [
      {
        id: newId(),
        instituteId,
        eventType: event.eventType,
        entityType: event.entityType,
        entityId: event.entityId,
        payload: event.payload,
        dedupeKey: event.dedupeKey,
        occurredAt: event.occurredAt ?? new Date(),
      },
    ],
    skipDuplicates: true,
  });
}
