import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compareHlc, encodeHlc, type Hlc } from "@/lib/hlc";
import { planFieldMerge } from "@/server/services/sync/handlers/master-update";

/**
 * Field-level LWW merge decision (sync-decision §6 M, 05 §4.2 walkthrough) —
 * pure-function unit + property tests. The 05 §9 testing table calls this
 * layer out explicitly: the merge is small and pure, exactly the shape
 * property testing eats ("push order ≠ HLC order" bugs).
 */

const hlc = (physical: number, device = "K7QX"): Hlc => ({
  physical,
  logical: 0,
  deviceId: device,
});

describe("planFieldMerge", () => {
  it("fast path: baseVersion == version applies everything", () => {
    const plan = planFieldMerge({
      baseVersion: 5,
      currentVersion: 5,
      rowHlc: encodeHlc(hlc(100)),
      fieldHlc: { phone: encodeHlc(hlc(999)) },
      hasFieldHlc: true,
      incoming: hlc(50),
      fields: ["phone", "address"],
    });
    expect(plan).toEqual({ applied: ["phone", "address"], conflicts: [] });
  });

  it("05 §4.2 walkthrough: disjoint edits both survive; older phone drops", () => {
    // Device K7QX fixed phone at 09:10 (already applied, field_hlc set);
    // device M2ZP pushes address+phone captured at 09:00 with stale base.
    const t0900 = hlc(9_00, "M2ZP");
    const plan = planFieldMerge({
      baseVersion: 5,
      currentVersion: 6,
      rowHlc: encodeHlc(hlc(9_10, "K7QX")),
      fieldHlc: { phone: encodeHlc(hlc(9_10, "K7QX")) },
      hasFieldHlc: true,
      incoming: t0900,
      fields: ["address", "phone"],
    });
    expect(plan.applied).toEqual(["address"]);
    expect(plan.conflicts).toEqual([
      { field: "phone", winningHlc: encodeHlc(hlc(9_10, "K7QX")) },
    ]);
  });

  it("newer incoming HLC wins a contested field", () => {
    const plan = planFieldMerge({
      baseVersion: 1,
      currentVersion: 3,
      rowHlc: encodeHlc(hlc(100)),
      fieldHlc: { name: encodeHlc(hlc(100)) },
      hasFieldHlc: true,
      incoming: hlc(200),
      fields: ["name"],
    });
    expect(plan).toEqual({ applied: ["name"], conflicts: [] });
  });

  it("equal HLC loses (replays are answered by idempotency, not merge)", () => {
    const same = hlc(100);
    const plan = planFieldMerge({
      baseVersion: 1,
      currentVersion: 2,
      rowHlc: encodeHlc(same),
      fieldHlc: { name: encodeHlc(same) },
      hasFieldHlc: true,
      incoming: same,
      fields: ["name"],
    });
    expect(plan.applied).toEqual([]);
  });

  it("tables without field_hlc degrade to whole-row LWW", () => {
    const stale = planFieldMerge({
      baseVersion: 1,
      currentVersion: 2,
      rowHlc: encodeHlc(hlc(500)),
      fieldHlc: {},
      hasFieldHlc: false,
      incoming: hlc(400),
      fields: ["name", "start_date"],
    });
    expect(stale.applied).toEqual([]);
    expect(stale.conflicts).toHaveLength(2);

    const fresh = planFieldMerge({
      baseVersion: 1,
      currentVersion: 2,
      rowHlc: encodeHlc(hlc(500)),
      fieldHlc: {},
      hasFieldHlc: false,
      incoming: hlc(600),
      fields: ["name"],
    });
    expect(fresh.applied).toEqual(["name"]);
  });

  it("PROPERTY: two concurrent single-field edits converge on the same winner regardless of arrival order", () => {
    const hlcArb = fc
      .record({
        physical: fc.integer({ min: 1, max: 10_000 }),
        logical: fc.integer({ min: 0, max: 0xffff }),
        device: fc.constantFrom("K7QX", "M2ZP", "A2B3"),
      })
      .map(({ physical, logical, device }) => ({
        physical,
        logical,
        deviceId: device,
      }));

    /** Apply one stale-base edit to a field_hlc store; return the new store. */
    const applyEdit = (
      store: { value: string; fieldHlc: Record<string, string> },
      edit: { value: string; hlc: Hlc },
    ): { value: string; fieldHlc: Record<string, string> } => {
      const plan = planFieldMerge({
        baseVersion: 1,
        currentVersion: 2, // always the stale path — pure LWW
        rowHlc: store.fieldHlc["f"] ?? encodeHlc({ physical: 0, logical: 0, deviceId: "S" }),
        fieldHlc: store.fieldHlc,
        hasFieldHlc: true,
        incoming: edit.hlc,
        fields: ["f"],
      });
      if (plan.applied.length === 0) return store;
      return { value: edit.value, fieldHlc: { f: encodeHlc(edit.hlc) } };
    };

    fc.assert(
      fc.property(hlcArb, hlcArb, (a, b) => {
        // Distinct writes (same HLC = same write; idempotency owns that).
        fc.pre(compareHlc(a, b) !== 0);
        const base = { value: "base", fieldHlc: {} };
        const ab = applyEdit(applyEdit(base, { value: "A", hlc: a }), {
          value: "B",
          hlc: b,
        });
        const ba = applyEdit(applyEdit(base, { value: "B", hlc: b }), {
          value: "A",
          hlc: a,
        });
        expect(ab).toEqual(ba);
        // And the winner is the HLC-greater edit, never the arrival order.
        expect(ab.value).toBe(compareHlc(a, b) > 0 ? "A" : "B");
      }),
    );
  });

  it("PROPERTY: replaying the same edit twice equals once (idempotent merge)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 0, max: 0xffff }),
        (physical, logical) => {
          const edit: Hlc = { physical, logical, deviceId: "K7QX" };
          const once = planFieldMerge({
            baseVersion: 1,
            currentVersion: 2,
            rowHlc: encodeHlc(edit),
            fieldHlc: { f: encodeHlc(edit) },
            hasFieldHlc: true,
            incoming: edit,
            fields: ["f"],
          });
          expect(once.applied).toEqual([]); // second application is a no-op
        },
      ),
    );
  });
});
