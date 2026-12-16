import { describe, expect, it } from "vitest";

import { DEVICE_CODE_PATTERN } from "@/lib/sync-protocol";
import { randomDeviceCode, tenantContextFor } from "@/server/services/sync/device";
import type { DeviceTokenContext } from "@/server/auth/device-token";

describe("randomDeviceCode", () => {
  it("always matches the ratified 4-char base32 pattern", () => {
    for (let i = 0; i < 200; i += 1) {
      expect(randomDeviceCode()).toMatch(DEVICE_CODE_PATTERN);
    }
  });
});

describe("tenantContextFor", () => {
  const base: DeviceTokenContext = {
    userId: "u1",
    instituteId: "inst-1",
    role: "receptionist",
    scopeVersion: 1,
    permissionsVersion: "v1",
    sessionId: "s1",
    jti: "j1",
  };

  it("builds a tenant context from the verified token", () => {
    expect(tenantContextFor(base, "req_1")).toEqual({
      instituteId: "inst-1",
      userId: "u1",
      role: "receptionist",
      requestId: "req_1",
    });
  });

  it("rejects institute-less (super_admin) tokens — sync is a tenant surface", () => {
    expect(() =>
      tenantContextFor({ ...base, instituteId: null, role: "super_admin" }, "req_1"),
    ).toThrowError(/institute accounts/);
  });
});
