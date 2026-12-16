import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { SyncRowSchema } from "@/lib/sync-protocol";
import { CIVIL_DATE_FIELDS, serializeSyncRow } from "@/server/services/sync/serialize";

describe("CIVIL_DATE_FIELDS", () => {
  it("every entry names a real DateTime field (typo guard)", () => {
    const models = new Map(
      Prisma.dmmf.datamodel.models.map((m) => [m.name, m]),
    );
    for (const entry of CIVIL_DATE_FIELDS) {
      const [modelName, fieldName] = entry.split(".");
      const field = models
        .get(modelName ?? "")
        ?.fields.find((f) => f.name === fieldName);
      expect(field, entry).toBeDefined();
      expect(field?.type, entry).toBe("DateTime");
    }
  });
});

describe("serializeSyncRow", () => {
  it("maps to snake_case, bigints to strings, instants to ISO, civil dates to YYYY-MM-DD", () => {
    const row = serializeSyncRow("Student", {
      id: "0197a000-0000-7000-8000-0000000000a1",
      instituteId: "0197a000-0000-7000-8000-00000000000a",
      fullName: "Ali Raza",
      gender: "male",
      dateOfBirth: new Date("2012-03-05T00:00:00.000Z"),
      admissionDate: new Date("2026-04-01T00:00:00.000Z"),
      status: "active",
      createdAt: new Date("2026-07-26T09:30:00.000Z"),
      version: 3,
      rowVersion: 184301n,
      hlc: "1753500000123-0002-K7QX",
      fieldHlc: { full_name: "1753500000123-0002-K7QX" },
      deletedAt: null,
    });

    expect(row).toMatchObject({
      id: "0197a000-0000-7000-8000-0000000000a1",
      institute_id: "0197a000-0000-7000-8000-00000000000a",
      full_name: "Ali Raza",
      date_of_birth: "2012-03-05",
      admission_date: "2026-04-01",
      created_at: "2026-07-26T09:30:00.000Z",
      version: 3,
      row_version: "184301",
      hlc: "1753500000123-0002-K7QX",
      field_hlc: { full_name: "1753500000123-0002-K7QX" },
      deleted_at: null,
    });
    // camelCase keys never leak to the wire.
    expect(Object.keys(row).some((k) => /[A-Z]/.test(k))).toBe(false);
    // The result parses as a protocol row image.
    expect(SyncRowSchema.safeParse(row).success).toBe(true);
  });

  it("skips absent fields and relations", () => {
    const row = serializeSyncRow("Class", {
      id: "0197a000-0000-7000-8000-0000000000c1",
      instituteId: "0197a000-0000-7000-8000-00000000000a",
      name: "Class 6",
      version: 1,
      rowVersion: 998n,
      hlc: "1753500000123-0000-K7QX",
    });
    expect(row).toEqual({
      id: "0197a000-0000-7000-8000-0000000000c1",
      institute_id: "0197a000-0000-7000-8000-00000000000a",
      name: "Class 6",
      version: 1,
      row_version: "998",
      hlc: "1753500000123-0000-K7QX",
    });
  });

  it("throws for unknown models", () => {
    expect(() => serializeSyncRow("NotAModel", {})).toThrowError(
      /not found in the Prisma datamodel/,
    );
  });
});
