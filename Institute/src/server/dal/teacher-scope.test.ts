import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/server/db/tenant";

const fakeTx = {
  teacher: { findFirst: vi.fn() },
  teacherAssignment: { findMany: vi.fn() },
};

vi.mock("@/server/db/rls", () => ({
  withTenantTransaction: vi.fn(
    async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn(fakeTx),
  ),
}));

import {
  assertTeacherOwns,
  buildTeacherScope,
  resolveTeacherScope,
  teacherOwns,
  type TeacherScopeGroup,
} from "@/server/dal/teacher-scope";

const GROUPS: TeacherScopeGroup[] = [
  {
    classId: "class-9",
    sectionId: "section-a",
    batchId: "batch-2026",
    subjectId: "subj-math",
  },
  {
    classId: "class-9",
    sectionId: "section-a",
    batchId: "batch-2026",
    subjectId: "subj-physics",
  },
  {
    classId: "class-10",
    sectionId: "section-b",
    batchId: "batch-2025",
    subjectId: "subj-math",
  },
];

function teacherCtx(role: TenantContext["role"] = "teacher"): TenantContext {
  return {
    instituteId: "inst-1",
    userId: "user-t1",
    role,
    requestId: "req-1",
  };
}

describe("buildTeacherScope / assertTeacherOwns", () => {
  const scope = buildTeacherScope("teacher-1", GROUPS);

  it("collects groups and distinct subject ids", () => {
    expect(scope.teacherId).toBe("teacher-1");
    expect(scope.groups).toHaveLength(3);
    expect(scope.subjectIds).toEqual(new Set(["subj-math", "subj-physics"]));
  });

  it("owns an assigned (class, section, batch) triple", () => {
    expect(() =>
      assertTeacherOwns(scope, {
        classId: "class-9",
        sectionId: "section-a",
        batchId: "batch-2026",
      }),
    ).not.toThrow();
  });

  it("narrows by subject when subjectId is given", () => {
    expect(
      teacherOwns(scope, {
        classId: "class-9",
        sectionId: "section-a",
        batchId: "batch-2026",
        subjectId: "subj-physics",
      }),
    ).toBe(true);
    // Same triple, subject the teacher does NOT teach there.
    expect(
      teacherOwns(scope, {
        classId: "class-10",
        sectionId: "section-b",
        batchId: "batch-2025",
        subjectId: "subj-physics",
      }),
    ).toBe(false);
  });

  it("throws PERM_FORBIDDEN (403) for an unassigned group", () => {
    let caught: unknown;
    try {
      assertTeacherOwns(scope, {
        classId: "class-9",
        sectionId: "section-b", // wrong section of an assigned class
        batchId: "batch-2026",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PERM_FORBIDDEN");
    expect((caught as AppError).status).toBe(403);
  });

  it("an empty scope owns nothing", () => {
    const empty = buildTeacherScope(null, []);
    expect(
      teacherOwns(empty, {
        classId: "class-9",
        sectionId: "section-a",
        batchId: "batch-2026",
      }),
    ).toBe(false);
  });
});

describe("resolveTeacherScope", () => {
  beforeEach(() => {
    fakeTx.teacher.findFirst.mockReset();
    fakeTx.teacherAssignment.findMany.mockReset();
  });

  it("rejects non-teacher roles", async () => {
    await expect(resolveTeacherScope(teacherCtx("admin"))).rejects.toMatchObject(
      { code: "PERM_FORBIDDEN", status: 403 },
    );
  });

  it("resolves assignments for the teacher linked to the session user", async () => {
    fakeTx.teacher.findFirst.mockResolvedValue({ id: "teacher-1" });
    fakeTx.teacherAssignment.findMany.mockResolvedValue(GROUPS);

    const scope = await resolveTeacherScope(teacherCtx());
    expect(scope.teacherId).toBe("teacher-1");
    expect(scope.groups).toHaveLength(3);
    expect(fakeTx.teacher.findFirst).toHaveBeenCalledWith({
      where: { userId: "user-t1" },
      select: { id: true },
    });
    expect(fakeTx.teacherAssignment.findMany).toHaveBeenCalledWith({
      where: { teacherId: "teacher-1" },
      select: {
        classId: true,
        sectionId: true,
        batchId: true,
        subjectId: true,
      },
    });
  });

  it("returns an empty scope when no teacher row exists (deny, not 500)", async () => {
    fakeTx.teacher.findFirst.mockResolvedValue(null);
    const scope = await resolveTeacherScope(teacherCtx());
    expect(scope.teacherId).toBeNull();
    expect(scope.groups).toHaveLength(0);
    expect(fakeTx.teacherAssignment.findMany).not.toHaveBeenCalled();
    expect(() =>
      assertTeacherOwns(scope, {
        classId: "class-9",
        sectionId: "section-a",
        batchId: "batch-2026",
      }),
    ).toThrow(AppError);
  });
});
