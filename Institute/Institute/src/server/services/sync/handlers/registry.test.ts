import { describe, expect, it } from "vitest";

import { MUTATION_TYPES, mutationType } from "@/lib/sync-protocol";
import {
  registerRebaseHandler,
  registeredMutationTypes,
  resolveRebaseHandler,
} from "@/server/services/sync/handlers";

describe("rebase handler registry", () => {
  it("registers the Stage-C catalog on import (master.create/master.update)", () => {
    expect(registeredMutationTypes()).toEqual(
      expect.arrayContaining([
        MUTATION_TYPES.masterCreate,
        MUTATION_TYPES.masterUpdate,
      ]),
    );
    expect(resolveRebaseHandler(MUTATION_TYPES.masterCreate)?.opSchemas).toEqual([1]);
    expect(resolveRebaseHandler(MUTATION_TYPES.masterUpdate)?.opSchemas).toEqual([1]);
  });

  it("unknown types resolve to undefined (push core dead-letters SYNC_SUPERSEDED)", () => {
    expect(resolveRebaseHandler(mutationType("nosuch.mutation"))).toBeUndefined();
  });

  it("fees.recordPayment is registered SERIALIZABLE — the ONE money case (§5)", () => {
    const registration = resolveRebaseHandler(mutationType("fees.recordPayment"));
    expect(registration?.serializable).toBe(true);
    expect(registration?.opSchemas).toEqual([1]);
  });

  it("rejects duplicate registration (programming error)", () => {
    expect(() =>
      registerRebaseHandler(MUTATION_TYPES.masterCreate, {
        handler: () => Promise.reject(new Error("unreachable")),
        opSchemas: [1],
      }),
    ).toThrowError(/already registered/);
  });
});
