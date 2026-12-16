import { describe, expect, it } from "vitest";

// The barrel side-effect-imports every contribution file (academic.ts) —
// exactly how the push core sees the registry at dispatch time.
import {
  registerMasterTableConfig,
  registeredMasterTables,
  resolveMasterTableConfig,
} from "@/server/services/sync/handlers";

describe("master-table contribution registry", () => {
  it("registers the academic contribution on barrel import", () => {
    expect(registeredMasterTables().sort()).toEqual(
      expect.arrayContaining([
        "academic_sessions",
        "batches",
        "classes",
        "sections",
        "subjects",
      ]),
    );
    const classes = resolveMasterTableConfig("classes");
    expect(classes?.delegate).toBe("class");
    expect(classes?.createPermission).toBe("classes:create");
    expect(classes?.fields["name"]?.field).toBe("name");
  });

  it("unregistered tables resolve to undefined (VAL_TABLE_NOT_WHITELISTED upstream)", () => {
    expect(resolveMasterTableConfig("fee_payments")).toBeUndefined();
  });

  it("rejects duplicate table registration (programming error)", () => {
    expect(() =>
      registerMasterTableConfig("classes", {
        delegate: "class",
        module: "classes",
        entity: "class",
        createPermission: "classes:create",
        updatePermission: "classes:update",
        notFoundCode: "CLS_NOT_FOUND",
        hasFieldHlc: true,
        fields: {},
      }),
    ).toThrowError(/already registered/);
  });
});
