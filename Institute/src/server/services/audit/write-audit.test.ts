import { describe, expect, it, vi } from "vitest";

import { isUuid } from "@/lib/ids";
import type { TenantContext } from "@/server/db/tenant";

import { writeAudit, type AuditWriter } from "./write-audit";

const ctx: TenantContext = {
  instituteId: "0197a000-0000-7000-8000-00000000000a",
  userId: "0197a000-0000-7000-8000-0000000000e1",
  role: "receptionist",
  requestId: "req_audit",
  onBehalfOf: "0197a000-0000-7000-8000-0000000000e2",
};

function fakeTx() {
  const create = vi.fn().mockResolvedValue({});
  return { tx: { auditLog: { create } } as unknown as AuditWriter, create };
}

describe("writeAudit", () => {
  it("writes the ADR-6 envelope from context + entry", async () => {
    const { tx, create } = fakeTx();
    const occurredAt = new Date("2026-07-26T09:00:00Z");
    await writeAudit(tx, ctx, {
      action: "fees.payment.recorded",
      entityType: "fee_payment",
      entityId: "0197a000-0000-7000-8000-0000000000f9",
      after: { amountPaisa: "150000" },
      occurredAt,
    });

    expect(create).toHaveBeenCalledTimes(1);
    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      occurredAt,
      instituteId: ctx.instituteId,
      actorId: ctx.userId,
      actorRole: "receptionist",
      onBehalfOf: ctx.onBehalfOf,
      action: "fees.payment.recorded",
      entityType: "fee_payment",
      entityId: "0197a000-0000-7000-8000-0000000000f9",
      after: { amountPaisa: "150000" },
      requestId: "req_audit",
      source: "online", // default
    });
    expect(isUuid(data.id as string)).toBe(true);
  });

  it("honors an explicit sync source", async () => {
    const { tx, create } = fakeTx();
    await writeAudit(tx, ctx, {
      action: "attendance.sheet.corrected",
      entityType: "attendance_sheet",
      entityId: "0197a000-0000-7000-8000-0000000000fa",
      source: "sync",
    });
    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data.source).toBe("sync");
    expect(data.occurredAt).toBeInstanceOf(Date);
  });
});
