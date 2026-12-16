import { describe, expect, it } from "vitest";

import { AppError } from "@/lib/errors";
import { assertClientSchema } from "@/server/services/sync/gate";

describe("assertClientSchema (426 gate, sync spec §8)", () => {
  it("passes at or above the minimum", () => {
    expect(() => assertClientSchema(3, 3)).not.toThrow();
    expect(() => assertClientSchema(9, 3)).not.toThrow();
  });

  it("throws 426 SYNC_UPGRADE_REQUIRED with the protocol details below it", () => {
    let caught: unknown;
    try {
      assertClientSchema(2, 3, "2026.07.01-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    const appError = caught as AppError;
    expect(appError.code).toBe("SYNC_UPGRADE_REQUIRED");
    expect(appError.status).toBe(426);
    expect(appError.details).toEqual({
      minSchemaVersion: 3,
      minClientBuild: "2026.07.01-1",
    });
  });

  it("omits the sentinel '0' minClientBuild from details", () => {
    try {
      assertClientSchema(1, 2, "0");
      expect.unreachable();
    } catch (error) {
      expect((error as AppError).details).toEqual({ minSchemaVersion: 2 });
    }
  });
});
