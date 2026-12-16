import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  instituteId: "0198c0de-0000-7000-8000-000000000001",
  userId: "0198c0de-0000-7000-8000-000000000002",
  tx: {
    $queryRaw:
      vi.fn<
        (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<Array<{ id: string }>>
      >(),
    institute: {
      findFirst: vi.fn<() => Promise<{ id: string } | null>>(),
    },
    user: {
      count: vi.fn<(args: unknown) => Promise<number>>(),
      create: vi.fn<
        (args: {
          data: {
            instituteId: string;
            role: string;
            mustChangePassword: boolean;
          };
        }) => Promise<void>
      >(),
      findFirst: vi.fn<
        (args: unknown) => Promise<{
          id: string;
          email: string;
          fullName: string;
          role: string;
          status: string;
        } | null>
      >(),
      update: vi.fn<
        (args: {
          where: { id: string };
          data: {
            role?: string;
            deletedAt?: Date;
            updatedBy?: string;
            version?: { increment: number };
          };
        }) => Promise<void>
      >(),
    },
    session: {
      updateMany:
        vi.fn<
          (args: {
            where: { userId: string; revokedAt: null };
            data: { revokedAt: Date; revokeReason: string };
          }) => Promise<void>
        >(),
    },
  },
  requirePlatformAccess: vi.fn<
    () => Promise<{
      session: { user: { id: string } };
      ctx: { userId: string; requestId: string };
    }>
  >(),
  writeAudit:
    vi.fn<
      (tx: unknown, ctx: unknown, event: { action: string }) => Promise<void>
    >(),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(() =>
    Promise.resolve(new Headers({ "x-request-id": "request-1" })),
  ),
}));
vi.mock("@/lib/ids", () => ({ newId: () => mocks.userId }));
vi.mock("@/server/auth", () => ({ unstable_update: vi.fn() }));
vi.mock("@/server/auth/session", () => ({ requireSession: vi.fn() }));
vi.mock("@/server/db/rls", () => ({
  withPlatformTransaction: vi.fn(
    (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      Promise.resolve(fn(mocks.tx)),
  ),
}));
vi.mock("@/server/services/audit", () => ({
  writeAudit: mocks.writeAudit,
}));
vi.mock("@/server/services/platform", () => ({
  hashPassword: (password: string) => Promise.resolve(`hashed:${password}`),
  provisionInstitute: vi.fn(),
}));
vi.mock("./queries", () => ({
  requirePlatformAccess: mocks.requirePlatformAccess,
}));
vi.mock("./temp-password", () => ({
  generateTempPassword: () => "one-time-test-password",
}));

import {
  deactivateInstituteUserAction,
  provisionInstituteUserAction,
  setInstituteUserRoleAction,
} from "./actions";

describe("platform institute user actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePlatformAccess.mockResolvedValue({
      session: { user: { id: "super-admin" } },
      ctx: { userId: "super-admin", requestId: "request-1" },
    });
    mocks.tx.$queryRaw.mockResolvedValue([{ id: mocks.instituteId }]);
  });

  it("provisions a tenant account with the selected predefined role", async () => {
    mocks.tx.institute.findFirst.mockResolvedValue({ id: mocks.instituteId });
    mocks.tx.user.findFirst.mockResolvedValue(null);

    const result = await provisionInstituteUserAction({
      instituteId: mocks.instituteId,
      email: "teacher@example.test",
      fullName: "Example Teacher",
      role: "teacher",
    });

    expect(result.ok).toBe(true);
    expect(mocks.requirePlatformAccess).toHaveBeenCalledWith(
      "institute-users:create",
    );
    const createCall = mocks.tx.user.create.mock.calls[0]?.[0];
    expect(createCall?.data).toMatchObject({
      instituteId: mocks.instituteId,
      role: "teacher",
      mustChangePassword: true,
    });
    expect(mocks.writeAudit.mock.calls[0]?.[2].action).toBe(
      "platform.institute_user.provisioned",
    );
  });

  it("updates a user's role and revokes existing sessions", async () => {
    mocks.tx.user.findFirst.mockResolvedValue({
      id: mocks.userId,
      email: "teacher@example.test",
      fullName: "Example Teacher",
      role: "teacher",
      status: "active",
    });

    const result = await setInstituteUserRoleAction({
      instituteId: mocks.instituteId,
      userId: mocks.userId,
      role: "receptionist",
    });

    expect(result).toEqual({ ok: true, data: { role: "receptionist" } });
    expect(mocks.requirePlatformAccess).toHaveBeenCalledWith(
      "institute-users:update",
    );
    const updateCall = mocks.tx.user.update.mock.calls[0]?.[0];
    expect(updateCall?.data).toMatchObject({
      role: "receptionist",
      updatedBy: "super-admin",
    });
    const sessionUpdate = mocks.tx.session.updateMany.mock.calls[0]?.[0];
    expect(sessionUpdate?.data.revokeReason).toBe("role_changed");
  });

  it("does not remove an institute's last active admin", async () => {
    mocks.tx.user.findFirst.mockResolvedValue({
      id: mocks.userId,
      email: "admin@example.test",
      fullName: "Example Admin",
      role: "admin",
      status: "active",
    });
    mocks.tx.user.count.mockResolvedValue(0);

    const result = await setInstituteUserRoleAction({
      instituteId: mocks.instituteId,
      userId: mocks.userId,
      role: "teacher",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.error.code).toBe("TENANT_LAST_ACTIVE_ADMIN");
    }
    expect(mocks.tx.user.update).not.toHaveBeenCalled();
    expect(mocks.writeAudit).not.toHaveBeenCalled();
  });

  it("soft-deactivates accounts, revokes sessions, and writes an audit event", async () => {
    mocks.tx.user.findFirst.mockResolvedValue({
      id: mocks.userId,
      email: "teacher@example.test",
      fullName: "Example Teacher",
      role: "teacher",
      status: "active",
    });

    const result = await deactivateInstituteUserAction({
      instituteId: mocks.instituteId,
      userId: mocks.userId,
    });

    expect(result).toEqual({ ok: true, data: { deactivated: true } });
    expect(mocks.requirePlatformAccess).toHaveBeenCalledWith(
      "institute-users:delete",
    );
    const updateCall = mocks.tx.user.update.mock.calls[0]?.[0];
    expect(updateCall?.data.deletedAt).toBeInstanceOf(Date);
    expect(updateCall?.data.updatedBy).toBe("super-admin");
    const sessionUpdate = mocks.tx.session.updateMany.mock.calls[0]?.[0];
    expect(sessionUpdate?.data.revokeReason).toBe("account_deactivated");
    expect(mocks.writeAudit.mock.calls[0]?.[2].action).toBe(
      "platform.institute_user.deactivated",
    );
  });
});
