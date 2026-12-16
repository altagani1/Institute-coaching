import { describe, expect, it, vi } from "vitest";

import { applyActionError, type FormErrorSink } from "@/lib/errors";

function sink() {
  const setError = vi.fn<FormErrorSink["setError"]>();
  return { setError } satisfies FormErrorSink;
}

describe("applyActionError (06 §5 uniform error display)", () => {
  it("maps VAL_INVALID_INPUT issues onto fields, focusing the first", () => {
    const form = sink();
    const result = applyActionError(form, {
      code: "VAL_INVALID_INPUT",
      message: "Input validation failed.",
      details: {
        issues: [
          { path: "name", code: "too_small", message: "Name is required" },
          { path: "capacity", code: "too_big", message: "Too large" },
        ],
      },
      requestId: "req_1",
    });
    expect(result).toEqual({ kind: "fields", issueCount: 2 });
    expect(form.setError).toHaveBeenCalledTimes(2);
    expect(form.setError).toHaveBeenNthCalledWith(
      1,
      "name",
      { type: "server", message: "Name is required" },
      { shouldFocus: true },
    );
    expect(form.setError).toHaveBeenNthCalledWith(
      2,
      "capacity",
      { type: "server", message: "Too large" },
      { shouldFocus: false },
    );
  });

  it("VAL_INVALID_INPUT without parseable issues falls back to a form alert", () => {
    const form = sink();
    const result = applyActionError(form, {
      code: "VAL_INVALID_INPUT",
      message: "Input validation failed.",
      requestId: "req_2",
    });
    expect(result).toEqual({
      kind: "form",
      code: "VAL_INVALID_INPUT",
      message: "Input validation failed.",
    });
    expect(form.setError).not.toHaveBeenCalled();
  });

  it("domain and permission codes present as a form-level alert", () => {
    const form = sink();
    for (const code of ["CLS_DUPLICATE_NAME", "PERM_FORBIDDEN"] as const) {
      expect(
        applyActionError(form, { code, message: "m", requestId: "r" }),
      ).toEqual({ kind: "form", code, message: "m" });
    }
    expect(form.setError).not.toHaveBeenCalled();
  });

  it("retryable prefixes (SYNC_/RATE_/INT_) present as retry toasts", () => {
    const form = sink();
    for (const code of [
      "SYNC_WRITES_FROZEN",
      "RATE_LIMITED",
      "INT_UNEXPECTED",
    ] as const) {
      expect(
        applyActionError(form, { code, message: "m", requestId: "r" }),
      ).toEqual({ kind: "retryable", code, message: "m" });
    }
  });
});
