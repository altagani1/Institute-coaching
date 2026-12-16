import { describe, expect, it } from "vitest";
import { forbiddenError, toEnvelope } from "@/lib/errors";
import { fail, ok, type ActionResult } from "@/lib/result";

describe("ActionResult", () => {
  it("ok() wraps data in the success branch", () => {
    const result = ok({ id: "stu_1" });
    expect(result).toEqual({ ok: true, data: { id: "stu_1" } });
  });

  it("ok() supports undefined data (void actions)", () => {
    expect(ok(undefined)).toEqual({ ok: true, data: undefined });
  });

  it("fail() wraps an ADR-9 envelope in the failure branch", () => {
    const envelope = toEnvelope(forbiddenError(), "req_9");
    const result = fail(envelope);
    expect(result).toEqual({ ok: false, error: envelope });
  });

  it("narrows via the ok discriminant", () => {
    const results: Array<ActionResult<number>> = [
      ok(42),
      fail(toEnvelope(forbiddenError(), "req_10")),
    ];
    for (const result of results) {
      if (result.ok) {
        expect(result.data).toBe(42);
      } else {
        expect(result.error.error.code).toBe("PERM_FORBIDDEN");
        expect(result.error.error.requestId).toBe("req_10");
      }
    }
  });
});
