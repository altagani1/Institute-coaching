import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AppError,
  forbiddenError,
  GLOBAL_ERROR_PREFIXES,
  isRetryableCode,
  MODULE_ERROR_PREFIXES,
  notFoundError,
  toEnvelope,
  validationError,
} from "@/lib/errors";

describe("AppError", () => {
  it("carries code, message, status, details and cause", () => {
    const cause = new Error("db down");
    const err = new AppError("FEE_RECEIPT_ALREADY_VOIDED", "Already voided", 409, {
      details: { receiptNo: "RCP-2026-000123" },
      cause,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("AppError");
    expect(err.code).toBe("FEE_RECEIPT_ALREADY_VOIDED");
    expect(err.message).toBe("Already voided");
    expect(err.status).toBe(409);
    expect(err.details).toEqual({ receiptNo: "RCP-2026-000123" });
    expect(err.cause).toBe(cause);
  });

  it("defaults status to 500 with no details/cause", () => {
    const err = new AppError("INT_UNEXPECTED", "boom");
    expect(err.status).toBe(500);
    expect(err.details).toBeUndefined();
    expect(err.cause).toBeUndefined();
  });
});

describe("prefix registry", () => {
  it("contains the 15 ADR-10 module prefixes and 7 globals", () => {
    expect(MODULE_ERROR_PREFIXES).toEqual([
      "CLS", "SUB", "STU", "TCH", "ATT", "FEE", "EXP", "NTF",
      "DSH", "ANN", "QBK", "TST", "MRK", "PTL", "RPT",
    ]);
    expect(GLOBAL_ERROR_PREFIXES).toEqual([
      "AUTH", "VAL", "TENANT", "PERM", "SYNC", "RATE", "INT",
    ]);
  });
});

describe("isRetryableCode", () => {
  it("marks SYNC_/RATE_/INT_ retryable", () => {
    expect(isRetryableCode("SYNC_CLOCK_SKEW")).toBe(true);
    expect(isRetryableCode("RATE_LIMITED")).toBe(true);
    expect(isRetryableCode("INT_UNEXPECTED")).toBe(true);
  });

  it("marks VAL_/PERM_/AUTH_ and domain codes terminal", () => {
    expect(isRetryableCode("VAL_INVALID_INPUT")).toBe(false);
    expect(isRetryableCode("PERM_FORBIDDEN")).toBe(false);
    expect(isRetryableCode("AUTH_SESSION_EXPIRED")).toBe(false);
    expect(isRetryableCode("FEE_RECEIPT_ALREADY_VOIDED")).toBe(false);
    expect(isRetryableCode("TENANT_MISMATCH")).toBe(false);
  });
});

describe("toEnvelope", () => {
  it("serializes an AppError per ADR-9", () => {
    const err = new AppError("STU_NOT_FOUND", "Student not found", 404, {
      details: { studentId: "abc" },
    });
    expect(toEnvelope(err, "req_01H")).toEqual({
      error: {
        code: "STU_NOT_FOUND",
        message: "Student not found",
        details: { studentId: "abc" },
        requestId: "req_01H",
      },
    });
  });

  it("omits details when the AppError has none", () => {
    const envelope = toEnvelope(forbiddenError(), "req_1");
    expect(envelope.error.code).toBe("PERM_FORBIDDEN");
    expect("details" in envelope.error).toBe(false);
  });

  it("converts a raw ZodError to a VAL_ envelope", () => {
    const parsed = z.object({ name: z.string() }).safeParse({});
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const envelope = toEnvelope(parsed.error, "req_2");
    expect(envelope.error.code).toBe("VAL_INVALID_INPUT");
    expect(envelope.error.requestId).toBe("req_2");
  });

  it("hides unknown errors behind INT_UNEXPECTED", () => {
    const envelope = toEnvelope(new Error("secret internals"), "req_3");
    expect(envelope).toEqual({
      error: {
        code: "INT_UNEXPECTED",
        message: "An unexpected error occurred.",
        requestId: "req_3",
      },
    });
  });

  it("handles non-Error throwables", () => {
    expect(toEnvelope("oops", "req_4").error.code).toBe("INT_UNEXPECTED");
    expect(toEnvelope(undefined, "req_5").error.code).toBe("INT_UNEXPECTED");
  });
});

describe("typed constructors", () => {
  it("validationError carries Zod issue paths in details", () => {
    const parsed = z
      .object({ name: z.string().min(2), nested: z.object({ age: z.number() }) })
      .safeParse({ name: "a", nested: { age: "x" } });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const err = validationError(parsed.error);
    expect(err.code).toBe("VAL_INVALID_INPUT");
    expect(err.status).toBe(400);
    expect(err.cause).toBe(parsed.error);
    const details = err.details as {
      issues: Array<{ path: string; code: string; message: string }>;
    };
    expect(details.issues.map((issue) => issue.path)).toEqual([
      "name",
      "nested.age",
    ]);
    expect(details.issues[0]?.message).toBeTruthy();
  });

  it("forbiddenError is PERM_FORBIDDEN 403 with a default message", () => {
    const err = forbiddenError();
    expect(err.code).toBe("PERM_FORBIDDEN");
    expect(err.status).toBe(403);
    expect(err.message).toMatch(/permission/i);
    expect(forbiddenError("No fee voiding").message).toBe("No fee voiding");
  });

  it("notFoundError is 404 with the given module code", () => {
    const err = notFoundError("CLS_NOT_FOUND", "Class not found");
    expect(err.code).toBe("CLS_NOT_FOUND");
    expect(err.status).toBe(404);
    expect(err.message).toBe("Class not found");
  });
});
