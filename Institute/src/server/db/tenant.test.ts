import { describe, expect, it } from "vitest";

import { AppError } from "@/lib/errors";

import {
  scopeQueryArgs,
  SOFT_DELETE_MODELS,
  TENANT_MODELS,
  type TenantContext,
} from "./tenant";

const INSTITUTE_A = "0197a000-0000-7000-8000-00000000000a";
const INSTITUTE_B = "0197a000-0000-7000-8000-00000000000b";

const ctx: TenantContext = {
  instituteId: INSTITUTE_A,
  userId: "0197a000-0000-7000-8000-0000000000e1",
  role: "admin",
  requestId: "req_test",
};

function expectAppError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return;
  }
  expect.unreachable(`expected ${code} to be thrown`);
}

describe("model list derivation (runtime datamodel, not a hand-list)", () => {
  it("derives tenant + soft-delete model sets from Prisma.dmmf", () => {
    expect(TENANT_MODELS.has("Student")).toBe(true);
    expect(TENANT_MODELS.has("FeePayment")).toBe(true);
    expect(TENANT_MODELS.has("AuditLog")).toBe(true);
    expect(TENANT_MODELS.has("Institute")).toBe(false);
    expect(SOFT_DELETE_MODELS.has("Student")).toBe(true);
    expect(SOFT_DELETE_MODELS.has("FeePayment")).toBe(false); // append-only (ADR-6)
    expect(TENANT_MODELS.size).toBeGreaterThan(70);
  });
});

describe("tenant filter injection", () => {
  it("injects instituteId into reads", () => {
    const scoped = scopeQueryArgs("Class", "findMany", { where: { name: "6th" } }, ctx);
    expect(scoped.where).toMatchObject({ name: "6th", instituteId: INSTITUTE_A });
  });

  it("injects instituteId into unique reads and where-writes", () => {
    for (const op of ["findUnique", "update", "delete", "upsert"]) {
      const scoped = scopeQueryArgs("Class", op, { where: { id: "x" } }, ctx);
      expect(scoped.where).toMatchObject({ id: "x", instituteId: INSTITUTE_A });
    }
  });

  it("accepts an explicit matching instituteId", () => {
    const scoped = scopeQueryArgs(
      "Class",
      "findMany",
      { where: { instituteId: INSTITUTE_A } },
      ctx,
    );
    expect(scoped.where).toEqual({ instituteId: INSTITUTE_A, deletedAt: null });
  });

  it("rejects a mismatched or non-literal instituteId filter", () => {
    expectAppError(
      () => scopeQueryArgs("Class", "findMany", { where: { instituteId: INSTITUTE_B } }, ctx),
      "TENANT_MISMATCH",
    );
    expectAppError(
      () =>
        scopeQueryArgs(
          "Class",
          "findMany",
          { where: { instituteId: { in: [INSTITUTE_A, INSTITUTE_B] } } },
          ctx,
        ),
      "TENANT_MISMATCH",
    );
  });
});

describe("create data scoping", () => {
  it("injects instituteId into create data", () => {
    const scoped = scopeQueryArgs("Class", "create", { data: { name: "7th" } }, ctx);
    expect(scoped.data).toEqual({ name: "7th", instituteId: INSTITUTE_A });
  });

  it("maps createMany arrays", () => {
    const scoped = scopeQueryArgs(
      "Class",
      "createMany",
      { data: [{ name: "a" }, { name: "b", instituteId: INSTITUTE_A }] },
      ctx,
    );
    expect(scoped.data).toEqual([
      { name: "a", instituteId: INSTITUTE_A },
      { name: "b", instituteId: INSTITUTE_A },
    ]);
  });

  it("accepts the relation form only when connecting the tenant institute", () => {
    const args = {
      data: { name: "x", institute: { connect: { id: INSTITUTE_A } } },
    };
    const scoped = scopeQueryArgs("Class", "create", args, ctx);
    // No scalar injected alongside the relation (Prisma forbids mixing).
    expect(scoped.data).toEqual(args.data);

    expectAppError(
      () =>
        scopeQueryArgs(
          "Class",
          "create",
          { data: { institute: { connect: { id: INSTITUTE_B } } } },
          ctx,
        ),
      "TENANT_MISMATCH",
    );
  });

  it("rejects cross-tenant create data (the task-critical guard)", () => {
    expectAppError(
      () => scopeQueryArgs("Class", "create", { data: { instituteId: INSTITUTE_B } }, ctx),
      "TENANT_MISMATCH",
    );
  });

  it("rejects tenant reassignment in updates, allows a redundant match", () => {
    expectAppError(
      () =>
        scopeQueryArgs(
          "Class",
          "update",
          { where: { id: "x" }, data: { instituteId: INSTITUTE_B } },
          ctx,
        ),
      "TENANT_MISMATCH",
    );
    expectAppError(
      () =>
        scopeQueryArgs(
          "Class",
          "updateMany",
          { where: {}, data: { instituteId: { set: INSTITUTE_B } } },
          ctx,
        ),
      "TENANT_MISMATCH",
    );
    const ok = scopeQueryArgs(
      "Class",
      "update",
      { where: { id: "x" }, data: { instituteId: INSTITUTE_A, name: "y" } },
      ctx,
    );
    expect(ok.where).toMatchObject({ instituteId: INSTITUTE_A });
  });

  it("scopes the create arm of upsert", () => {
    const scoped = scopeQueryArgs(
      "Class",
      "upsert",
      { where: { id: "x" }, create: { name: "n" }, update: { name: "n" } },
      ctx,
    );
    expect(scoped.create).toEqual({ name: "n", instituteId: INSTITUTE_A });
    expect(scoped.where).toMatchObject({ instituteId: INSTITUTE_A });
  });
});

describe("soft-delete default (ADR-6)", () => {
  it("adds deletedAt: null to reads on SOFT models", () => {
    const scoped = scopeQueryArgs("Student", "findMany", {}, ctx);
    expect(scoped.where).toMatchObject({ deletedAt: null });
  });

  it("does not touch models without deletedAt", () => {
    const scoped = scopeQueryArgs("AuditLog", "findMany", {}, ctx);
    expect(scoped.where).toEqual({ instituteId: INSTITUTE_A });
  });

  it("escape hatch: an explicit top-level deletedAt suppresses the default", () => {
    const onlyDeleted = scopeQueryArgs(
      "Student",
      "findMany",
      { where: { deletedAt: { not: null } } },
      ctx,
    );
    expect(onlyDeleted.where).toEqual({
      deletedAt: { not: null },
      instituteId: INSTITUTE_A,
    });

    const includeDeleted = scopeQueryArgs(
      "Student",
      "findMany",
      { where: { deletedAt: {} } },
      ctx,
    );
    expect(includeDeleted.where).toEqual({ deletedAt: {}, instituteId: INSTITUTE_A });
  });

  it("does not add the filter to writes (restores stay possible)", () => {
    const scoped = scopeQueryArgs(
      "Student",
      "update",
      { where: { id: "x" }, data: { deletedAt: null } },
      ctx,
    );
    expect(scoped.where).toEqual({ id: "x", instituteId: INSTITUTE_A });
  });
});

describe("platform / unscoped models", () => {
  it("scopes Institute by id and forbids minting/removing institutes", () => {
    const scoped = scopeQueryArgs("Institute", "findMany", {}, ctx);
    expect(scoped.where).toEqual({ id: INSTITUTE_A });
    expectAppError(
      () => scopeQueryArgs("Institute", "create", { data: { name: "evil" } }, ctx),
      "TENANT_MISMATCH",
    );
  });

  it("passes allowlisted platform/sync models through untouched", () => {
    const args = { where: { userId: "u" } };
    expect(scopeQueryArgs("SyncScopeVersion", "findMany", args, ctx)).toBe(args);
    expect(scopeQueryArgs("AcademyGroup", "findMany", args, ctx)).toBe(args);
  });

  it("throws for unknown models without institute_id (dev-time tripwire)", () => {
    expectAppError(
      () => scopeQueryArgs("BrandNewPlatformTable", "findMany", {}, ctx),
      "TENANT_UNSCOPED_MODEL",
    );
  });
});
