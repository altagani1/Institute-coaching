import { describe, expect, it } from "vitest";

// Barrel side-effect import: registers the master-table contributions the
// table→module mapping resolves through (same wiring the push core uses).
import "@/server/services/sync/handlers";

import { encodeHlc } from "@/lib/hlc";
import {
  HlcStringSchema,
  mutationType,
  type OutboxMutation,
  type PushResult,
} from "@/lib/sync-protocol";
import { syncInvalidationTags } from "@/server/services/sync/invalidation";

const IID = "0197f000-0000-7000-8000-000000000001";
const HLC = HlcStringSchema.parse(
  encodeHlc({ physical: 1_753_500_000_000, logical: 0, deviceId: "TEST" }),
);

let nextId = 1;
function mutation(
  type: string,
  args: OutboxMutation["args"],
  id = nextId++,
): OutboxMutation {
  return {
    mutationId: id,
    type: mutationType(type as `${string}.${string}`),
    opSchema: 1,
    hlc: HLC,
    args,
    entityIds: ["0197f000-0000-7000-8000-0000000000aa"],
    enqueuedAt: "2026-07-26T10:00:00.000Z",
  };
}

const applied = (mutationId: number): PushResult => ({
  mutationId,
  status: "applied",
});

describe("syncInvalidationTags", () => {
  it("maps fees.recordPayment to the fees tags the Server Actions updateTag", () => {
    const m = mutation("fees.recordPayment", {});
    expect(syncInvalidationTags(IID, [m], [applied(m.mutationId)])).toEqual([
      `fees:${IID}:summary`,
      `fees:${IID}:defaulters`,
    ]);
  });

  it("maps attendance.markSheet to the module + per-date tags", () => {
    const m = mutation("attendance.markSheet", { date: "2026-07-26" });
    expect(syncInvalidationTags(IID, [m], [applied(m.mutationId)])).toEqual([
      `attendance:${IID}`,
      `attendance:${IID}:2026-07-26`,
    ]);
  });

  it("maps students.admit to students AND fees (admission invoice, 08 §1.5)", () => {
    const m = mutation("students.admit", {});
    expect(syncInvalidationTags(IID, [m], [applied(m.mutationId)])).toEqual([
      `students:${IID}`,
      `fees:${IID}:summary`,
      `fees:${IID}:defaulters`,
    ]);
  });

  it("resolves master.* through the table registry to the owning module", () => {
    const student = mutation("master.update", { table: "students" });
    const teacher = mutation("master.create", { table: "teachers" });
    const section = mutation("master.update", { table: "sections" });
    const unknown = mutation("master.update", { table: "not_a_table" });
    const results = [
      applied(student.mutationId),
      applied(teacher.mutationId),
      applied(section.mutationId),
      applied(unknown.mutationId),
    ];
    expect(
      syncInvalidationTags(IID, [student, teacher, section, unknown], results),
    ).toEqual([`students:${IID}`, `teachers:${IID}`, `classes:${IID}`]);
  });

  it("counts held outcomes (a held payment IS a data change) but never skipped/rejected", () => {
    const heldPayment = mutation("fees.recordPayment", {});
    const skipped = mutation("expenses.createVoucher", {});
    const rejected = mutation("attendance.markSheet", { date: "2026-07-26" });
    const results: PushResult[] = [
      { mutationId: heldPayment.mutationId, status: "held", reason: "duplicate_suspect" },
      { mutationId: skipped.mutationId, status: "skipped" },
      {
        mutationId: rejected.mutationId,
        status: "rejected",
        error: { code: "ATT_FUTURE_DATE", message: "no" },
      },
    ];
    expect(
      syncInvalidationTags(IID, [heldPayment, skipped, rejected], results),
    ).toEqual([`fees:${IID}:summary`, `fees:${IID}:defaulters`]);
  });

  it("dedupes tags across a batch", () => {
    const a = mutation("fees.recordPayment", {});
    const b = mutation("fees.recordPayment", {});
    expect(
      syncInvalidationTags(
        IID,
        [a, b],
        [applied(a.mutationId), applied(b.mutationId)],
      ),
    ).toEqual([`fees:${IID}:summary`, `fees:${IID}:defaulters`]);
  });
});
