import { describe, expect, it } from "vitest";

import {
  assignTeacherSchema,
  subjectFormSchema,
} from "@/features/subjects/schemas";
import { newId } from "@/lib/ids";

describe("subjectFormSchema", () => {
  it("uppercase-normalizes the code (07 §2.7: PHY-11 and phy-11 collide)", () => {
    const parsed = subjectFormSchema.parse({ name: " Physics ", code: "phy-11" });
    expect(parsed).toEqual({ name: "Physics", code: "PHY-11" });
  });

  it("rejects an empty code", () => {
    expect(subjectFormSchema.safeParse({ name: "X", code: "  " }).success).toBe(
      false,
    );
  });
});

describe("assignTeacherSchema", () => {
  it("requires a client-minted UUIDv7 assignment id (03 §7.2 idempotency)", () => {
    const base = {
      teacherId: newId(),
      subjectId: newId(),
      classId: newId(),
      sectionId: newId(),
      batchId: newId(),
    };
    expect(
      assignTeacherSchema.safeParse({ ...base, assignmentId: newId() }).success,
    ).toBe(true);
    expect(
      assignTeacherSchema.safeParse({
        ...base,
        // v4 UUID — not v7 (no client-side idempotent replay guarantee)
        assignmentId: "9b2ddca0-1e2b-4a5c-8f3d-2b6a4c8e0f1a",
      }).success,
    ).toBe(false);
  });
});
