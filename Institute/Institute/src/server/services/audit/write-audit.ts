import type { Prisma } from "@prisma/client";

import { newId } from "@/lib/ids";
import type { TenantContext } from "@/server/db/tenant";

/**
 * Audit writer (ADR-6 envelope, 04 §5). Called by services INSIDE the same
 * transaction as the mutation — a committed mutation can never lose its audit
 * row, and a rolled-back mutation leaves no phantom.
 *
 * `server-only` note: runtime code must import this via the barrel
 * (`@/server/services/audit`), which carries the `server-only` poison pill.
 * This module deliberately omits it so the seed-callable provisioning service
 * (02 §17.2 — "the seed scripts call this service") can run under tsx.
 */

export type AuditSource = "online" | "sync";

export interface AuditEntry {
  /** Event name in ADR-4 format, e.g. `fees.payment.recorded`. */
  action: string;
  entityType: string;
  /**
   * The affected row's UUID (`audit_logs.entity_id` is a uuid column), or
   * `null` for surface-level events with no single row (e.g. report
   * exports, whose key rides in `after`).
   */
  entityId: string | null;
  /** Changed fields only; PII fields must arrive pre-masked (04 §5). */
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  /** 'online' (Server Actions, default) or 'sync' (rebase handlers). */
  source?: AuditSource;
  ip?: string;
  userAgent?: string;
  /** Clock override for deterministic seeding; defaults to now. */
  occurredAt?: Date;
}

/**
 * Structural transaction type: satisfied by the base `Prisma.TransactionClient`,
 * the tenant-scoped transaction (rls.ts) and the platform transaction alike.
 */
export interface AuditWriter {
  auditLog: {
    create(args: {
      data: Prisma.AuditLogUncheckedCreateInput;
    }): Prisma.PrismaPromise<unknown>;
  };
}

/** Insert one ADR-6 audit row inside the caller's transaction. */
export async function writeAudit(
  tx: AuditWriter,
  ctx: TenantContext,
  entry: AuditEntry,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      occurredAt: entry.occurredAt ?? new Date(),
      id: newId(),
      instituteId: ctx.instituteId,
      actorId: ctx.userId,
      actorRole: ctx.role,
      onBehalfOf: ctx.onBehalfOf,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      before: entry.before,
      after: entry.after,
      requestId: ctx.requestId,
      source: entry.source ?? "online",
      ip: entry.ip,
      userAgent: entry.userAgent,
    },
  });
}
