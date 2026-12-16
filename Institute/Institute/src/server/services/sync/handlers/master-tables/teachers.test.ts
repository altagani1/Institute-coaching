import { describe, expect, it } from "vitest";

// Import the contribution file directly (registering it on the shared
// registry) rather than through the handlers barrel: the barrel drags in
// every module's named handlers — and their transitive next-auth imports —
// which this pure-config suite does not need.
import { maskCnic } from "@/server/services/sync/handlers/master-tables/teachers";
import { resolveMasterTableConfig } from "@/server/services/sync/handlers/master-tables/registry";
import { decryptPii } from "@/server/crypto/pii";
import { hasPermission } from "@/lib/permissions";

/**
 * Teachers master-table contribution (07 §4.3/§4.5). The load-bearing
 * assertions are the SALARY GATE: `monthly_salary_paisa` must never be
 * writable through `master.*` on `teachers`, and every salary-carrying
 * surface must be admin-permission-gated.
 */

describe("teachers master-table config", () => {
  const config = resolveMasterTableConfig("teachers");

  it("registers with the teachers-module permissions and FHLC merge", () => {
    expect(config).toBeDefined();
    expect(config?.delegate).toBe("teacher");
    expect(config?.createPermission).toBe("teachers:create");
    expect(config?.updatePermission).toBe("teachers:update");
    expect(config?.hasFieldHlc).toBe(true);
  });

  it("SALARY GATE (07 §4.3, binding): monthly_salary_paisa is NOT in the field whitelist", () => {
    expect(config?.fields["monthly_salary_paisa"]).toBeUndefined();
  });

  it("server-owned lifecycle columns are NOT in the field whitelist", () => {
    for (const column of ["employee_no", "employment_status", "user_id", "photo_file_id"]) {
      expect(config?.fields[column], column).toBeUndefined();
    }
  });

  it("whitelists exactly the offline-editable profile fields", () => {
    expect(Object.keys(config?.fields ?? {}).sort()).toEqual([
      "address",
      "cnic",
      "experience_years",
      "full_name",
      "gender",
      "joining_date",
      "phone_e164",
    ]);
  });

  it("cnic is sensitive-at-rest: envelope + blind index in, mask out", () => {
    const cnic = config?.fields["cnic"];
    expect(cnic?.sensitive).toBeDefined();
    const parsed = cnic?.schema.parse("35202-1234567-1");
    expect(parsed).toBe("3520212345671");
    const columns = cnic?.sensitive?.toColumns("3520212345671") ?? {};
    expect(String(columns["cnicEnc"])).toMatch(/^v1\./);
    expect(decryptPii(String(columns["cnicEnc"]))).toBe("3520212345671");
    expect(String(columns["cnicHash"])).toMatch(/^[0-9a-f]{64}$/);
    expect(cnic?.sensitive?.redact("3520212345671")).toBe("•••••-•••••••-1");
    // Clearing the CNIC clears both derived columns.
    expect(cnic?.sensitive?.toColumns(null as unknown as string)).toEqual({
      cnicEnc: null,
      cnicHash: null,
    });
  });
});

describe("teacher satellite configs", () => {
  it("teacher_qualifications: teacher_id is a create-only checked reference", () => {
    const config = resolveMasterTableConfig("teacher_qualifications");
    expect(config?.delegate).toBe("teacherQualification");
    const teacherId = config?.fields["teacher_id"];
    expect(teacherId?.createOnly).toBe(true);
    expect(teacherId?.required).toBe(true);
    expect(teacherId?.references?.delegate).toBe("teacher");
    expect(config?.fields["degree"]?.required).toBe(true);
  });

  it("teacher_performance_notes: body required, rating bounded 1–5", () => {
    const config = resolveMasterTableConfig("teacher_performance_notes");
    expect(config?.fields["body"]?.required).toBe(true);
    const rating = config?.fields["rating"];
    expect(rating?.schema.safeParse(5).success).toBe(true);
    expect(rating?.schema.safeParse(0).success).toBe(false);
    expect(rating?.schema.safeParse(6).success).toBe(false);
    expect(rating?.schema.safeParse(null).success).toBe(true);
  });
});

describe("teacher_salary_revisions config (the admin-gated salary surface)", () => {
  const config = resolveMasterTableConfig("teacher_salary_revisions");

  it("salary fields are ADMIN-permission-gated (ADR-5 row 3)", () => {
    expect(config?.createPermission).toBe("teachers:update");
    expect(config?.updatePermission).toBe("teachers:update");
    // The gate bites because ONLY admin holds teachers writes:
    expect(hasPermission("admin", "teachers:update")).toBe(true);
    expect(hasPermission("teacher", "teachers:update")).toBe(false);
    expect(hasPermission("receptionist", "teachers:update")).toBe(false);
  });

  it("is append-only: every field is createOnly (master.update structurally impossible)", () => {
    const fields = Object.values(config?.fields ?? {});
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field.createOnly).toBe(true);
    }
  });

  it("amounts travel as paisa strings and land as JS integers (BigInt column)", () => {
    const paisa = config?.fields["monthly_salary_paisa"];
    expect(paisa?.required).toBe(true);
    expect(paisa?.schema.parse("4800000")).toBe(4800000);
    expect(paisa?.schema.safeParse("-1").success).toBe(false);
    expect(paisa?.schema.safeParse("12.5").success).toBe(false);
    expect(paisa?.schema.safeParse(4800000).success).toBe(false); // strings only
  });

  it("duplicates on (teacher_id, effective_from) reject with the domain code", () => {
    expect(config?.uniqueBy).toEqual({
      columns: ["teacher_id", "effective_from"],
      code: "TCH_SALARY_REVISION_EXISTS",
    });
  });

  it("no FHLC pack — append-only rows never merge per field", () => {
    expect(config?.hasFieldHlc).toBe(false);
  });
});

describe("maskCnic", () => {
  it("keeps only the check digit (04 §6.7 display rule)", () => {
    expect(maskCnic("3520212345671")).toBe("•••••-•••••••-1");
    expect(maskCnic(null)).toBeNull();
    expect(maskCnic("")).toBeNull();
  });
});
