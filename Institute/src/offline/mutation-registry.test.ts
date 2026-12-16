import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import {
  MUTATION_TYPES,
  mutationType,
  toHlcString,
} from "@/lib/sync-protocol";
import {
  getRegisteredMutation,
  isMasterTableWhitelisted,
  MASTER_OP_SCHEMA,
  MasterCreateArgsSchema,
  MasterUpdateArgsSchema,
  masterTableWhitelist,
  registeredMutationTypes,
  registerMasterTable,
  registerMutation,
  SERVER_OWNED_ROW_FIELDS,
  type MasterUpdateArgs,
  type OptimisticContext,
} from "@/offline/mutation-registry";
import { createTestDb } from "@/offline/test-kit";

const UUID_V4 = "7f9adfe2-9b53-4f9a-8f18-1c1a63a3d3aa";

function ctx(): OptimisticContext {
  return {
    hlc: toHlcString({ physical: 1_753_500_000_000, logical: 0, deviceId: "K7QX" }),
    enqueuedAt: "2026-07-26T10:00:00.000Z",
  };
}

describe("registry core", () => {
  it("registers the Stage-C generic pair", () => {
    const types = registeredMutationTypes();
    expect(types).toContain(MUTATION_TYPES.masterCreate);
    expect(types).toContain(MUTATION_TYPES.masterUpdate);
    expect(getRegisteredMutation(MUTATION_TYPES.masterCreate)?.opSchema).toBe(
      MASTER_OP_SCHEMA,
    );
    expect(getRegisteredMutation(mutationType("fees.voidPayment"))).toBe(
      undefined,
    );
  });

  it("rejects duplicate registrations and bad opSchema generations", () => {
    expect(() =>
      registerMutation({
        type: MUTATION_TYPES.masterCreate,
        opSchema: 1,
        argsSchema: z.unknown(),
        optimisticApply: () => undefined,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "SYNC_MUTATION_TYPE_TAKEN" }),
    );
    expect(() =>
      registerMutation({
        type: mutationType("marks.enterMarks"),
        opSchema: 0,
        argsSchema: z.unknown(),
        optimisticApply: () => undefined,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "SYNC_INVALID_REGISTRATION" }),
    );
  });

  it("later stages extend the registry without editing this module", () => {
    const registered = registerMutation({
      type: mutationType("expenses.createVoucher"),
      opSchema: 2,
      argsSchema: z.object({ voucherId: z.uuidv7() }),
      optimisticApply: () => undefined,
    });
    expect(getRegisteredMutation(mutationType("expenses.createVoucher"))).toBe(
      registered,
    );
    expect(() => registered.parseArgs({ voucherId: "nope" })).toThrow(
      z.ZodError,
    );
    expect(registered.parseArgs({ voucherId: newId() })).toEqual({
      voucherId: expect.any(String) as string,
    });
  });
});

describe("master table whitelist", () => {
  it("starts with the classes family only (Stage C)", () => {
    expect(masterTableWhitelist().sort()).toEqual([
      "batches",
      "classes",
      "sections",
      "subjects",
    ]);
    expect(isMasterTableWhitelisted("students")).toBe(false);
  });

  it("rejects args for tables outside the whitelist", () => {
    const result = MasterCreateArgsSchema.safeParse({
      table: "students",
      id: newId(),
      data: { first_name: "Ali" },
    });
    expect(result.success).toBe(false);
  });

  it("refuses non-mirror tables outright", () => {
    expect(() =>
      // @ts-expect-error deliberately not a mirror table name
      registerMasterTable("sync_devices"),
    ).toThrow(AppError);
  });

  it("accepts previously-rejected tables once whitelisted (extension seam)", () => {
    registerMasterTable("students");
    expect(
      MasterCreateArgsSchema.safeParse({
        table: "students",
        id: newId(),
        data: { first_name: "Ali" },
      }).success,
    ).toBe(true);
  });
});

describe("MasterCreateArgsSchema", () => {
  it("accepts a classes row with a client-minted UUIDv7 id", () => {
    const args = MasterCreateArgsSchema.parse({
      table: "classes",
      id: newId(),
      data: { name: "Grade 5", display_order: 5 },
    });
    expect(args.table).toBe("classes");
  });

  it("rejects a non-v7 id and a missing id", () => {
    expect(
      MasterCreateArgsSchema.safeParse({
        table: "classes",
        id: UUID_V4,
        data: { name: "Grade 5" },
      }).success,
    ).toBe(false);
    expect(
      MasterCreateArgsSchema.safeParse({
        table: "classes",
        data: { name: "Grade 5" },
      }).success,
    ).toBe(false);
  });

  it("rejects id smuggling, server-owned and local marker fields in data", () => {
    for (const field of ["id", ...SERVER_OWNED_ROW_FIELDS]) {
      expect(
        MasterCreateArgsSchema.safeParse({
          table: "classes",
          id: newId(),
          data: { name: "Grade 5", [field]: "smuggled" },
        }).success,
      ).toBe(false);
    }
  });
});

describe("MasterUpdateArgsSchema", () => {
  const base: MasterUpdateArgs = {
    table: "classes",
    id: newId(),
    baseVersion: 5,
    changedFields: { name: "Grade 6" },
  };

  it("accepts a minimal field-level update", () => {
    expect(MasterUpdateArgsSchema.parse(base)).toEqual(base);
  });

  it("rejects empty changedFields, id smuggling and server-owned fields", () => {
    expect(
      MasterUpdateArgsSchema.safeParse({ ...base, changedFields: {} }).success,
    ).toBe(false);
    expect(
      MasterUpdateArgsSchema.safeParse({
        ...base,
        changedFields: { id: newId() },
      }).success,
    ).toBe(false);
    expect(
      MasterUpdateArgsSchema.safeParse({
        ...base,
        changedFields: { name: "x", row_version: "999" },
      }).success,
    ).toBe(false);
  });

  it("rejects a non-positive baseVersion", () => {
    expect(
      MasterUpdateArgsSchema.safeParse({ ...base, baseVersion: 0 }).success,
    ).toBe(false);
  });
});

describe("generic optimistic apply", () => {
  it("master.create upserts a _pending mirror row", async () => {
    const db = createTestDb();
    const registration = getRegisteredMutation(MUTATION_TYPES.masterCreate);
    expect(registration).toBeDefined();
    const id = newId();
    const context = ctx();
    const args = registration!.parseArgs({
      table: "classes",
      id,
      data: { name: "Grade 5" },
    });
    await db.transaction("rw", db.classes, async (tx) => {
      await registration!.optimisticApply(tx, args, context);
    });
    const row = await db.classes.get(id);
    expect(row).toMatchObject({
      id,
      name: "Grade 5",
      _pending: true,
      _hlc: context.hlc,
    });
  });

  it("master.update merges changedFields onto the existing row", async () => {
    const db = createTestDb();
    const registration = getRegisteredMutation(MUTATION_TYPES.masterUpdate);
    const id = newId();
    await db.sections.put({
      id,
      class_id: newId(),
      name: "A",
      version: 3,
    });
    const context = ctx();
    const args = registration!.parseArgs({
      table: "sections",
      id,
      baseVersion: 3,
      changedFields: { name: "B" },
    });
    await db.transaction("rw", db.sections, async (tx) => {
      await registration!.optimisticApply(tx, args, context);
    });
    const row = await db.sections.get(id);
    expect(row).toMatchObject({
      id,
      name: "B",
      version: 3, // untouched — server owns it
      _pending: true,
      _hlc: context.hlc,
    });
  });

  it("master.update creates a skeleton when the row is not mirrored", async () => {
    const db = createTestDb();
    const registration = getRegisteredMutation(MUTATION_TYPES.masterUpdate);
    const id = newId();
    const args = registration!.parseArgs({
      table: "batches",
      id,
      baseVersion: 1,
      changedFields: { name: "2026-27" },
    });
    await db.transaction("rw", db.batches, async (tx) => {
      await registration!.optimisticApply(tx, args, ctx());
    });
    expect(await db.batches.get(id)).toMatchObject({
      id,
      name: "2026-27",
      _pending: true,
    });
  });
});
