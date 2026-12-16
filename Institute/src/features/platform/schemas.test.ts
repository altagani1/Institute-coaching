import { describe, expect, it } from "vitest";

import {
  createInstituteSchema,
  provisionAdminSchema,
  resetAdminPasswordSchema,
  setInstituteStatusSchema,
  slugSchema,
  startImpersonationSchema,
  suggestSlug,
  timezoneSchema,
} from "./schemas";

const VALID_CREATE = {
  name: "Alfalah Academy",
  slug: "alfalah-academy",
  timezone: "Asia/Karachi",
  adminEmail: "Admin@Alfalah.Test",
  adminFullName: "Ayesha Khan",
};

describe("createInstituteSchema (provisioning wizard input)", () => {
  it("accepts a valid payload and normalizes email + slug casing", () => {
    const parsed = createInstituteSchema.parse({
      ...VALID_CREATE,
      slug: "Alfalah-Academy".toLowerCase(),
      name: "  Alfalah Academy  ",
    });
    expect(parsed.name).toBe("Alfalah Academy");
    expect(parsed.adminEmail).toBe("admin@alfalah.test");
    expect(parsed.slug).toBe("alfalah-academy");
  });

  it("normalizes uppercase slugs instead of rejecting them", () => {
    expect(slugSchema.parse("Alfalah-Academy")).toBe("alfalah-academy");
  });

  it.each([
    ["spaces", "alfalah academy"],
    ["leading hyphen", "-alfalah"],
    ["trailing hyphen", "alfalah-"],
    ["double hyphen", "alfalah--academy"],
    ["underscore", "alfalah_academy"],
    ["too short", "a"],
  ])("rejects slug with %s", (_label, slug) => {
    expect(slugSchema.safeParse(slug).success).toBe(false);
  });

  it("rejects an invalid email and a too-short admin name", () => {
    expect(
      createInstituteSchema.safeParse({
        ...VALID_CREATE,
        adminEmail: "not-an-email",
      }).success,
    ).toBe(false);
    expect(
      createInstituteSchema.safeParse({ ...VALID_CREATE, adminFullName: "A" })
        .success,
    ).toBe(false);
  });

  it("rejects a bogus timezone, accepts real IANA zones", () => {
    expect(timezoneSchema.safeParse("Asia/Karachi").success).toBe(true);
    expect(timezoneSchema.safeParse("Mars/Olympus_Mons").success).toBe(false);
    expect(
      createInstituteSchema.safeParse({
        ...VALID_CREATE,
        timezone: "Not/AZone",
      }).success,
    ).toBe(false);
  });

  it("rejects a missing timezone (the form supplies the default)", () => {
    const { timezone: _tz, ...withoutTimezone } = VALID_CREATE;
    expect(createInstituteSchema.safeParse(withoutTimezone).success).toBe(
      false,
    );
  });
});

describe("admin provisioning / reset schemas", () => {
  const uuid = "0198c0de-0000-7000-8000-000000000000";

  it("provisionAdminSchema requires a uuid instituteId", () => {
    expect(
      provisionAdminSchema.safeParse({
        instituteId: "nope",
        email: "a@b.test",
        fullName: "Ayesha Khan",
      }).success,
    ).toBe(false);
    expect(
      provisionAdminSchema.safeParse({
        instituteId: uuid,
        email: "a@b.test",
        fullName: "Ayesha Khan",
      }).success,
    ).toBe(true);
  });

  it("resetAdminPasswordSchema requires both uuids", () => {
    expect(
      resetAdminPasswordSchema.safeParse({ instituteId: uuid, userId: uuid })
        .success,
    ).toBe(true);
    expect(
      resetAdminPasswordSchema.safeParse({ instituteId: uuid, userId: "x" })
        .success,
    ).toBe(false);
  });

  it("setInstituteStatusSchema only allows active|suspended", () => {
    expect(
      setInstituteStatusSchema.safeParse({
        instituteId: uuid,
        status: "archived",
      }).success,
    ).toBe(false);
    expect(
      setInstituteStatusSchema.safeParse({
        instituteId: uuid,
        status: "suspended",
      }).success,
    ).toBe(true);
  });

  it("startImpersonationSchema makes the reason mandatory (ADR-2 audit)", () => {
    expect(
      startImpersonationSchema.safeParse({ instituteId: uuid, reason: "  " })
        .success,
    ).toBe(false);
    expect(
      startImpersonationSchema.safeParse({ instituteId: uuid, reason: "abc" })
        .success,
    ).toBe(false);
    expect(
      startImpersonationSchema.safeParse({
        instituteId: uuid,
        reason: "Investigating fee receipt issue",
      }).success,
    ).toBe(true);
  });
});

describe("suggestSlug", () => {
  it.each([
    ["Alfalah Academy", "alfalah-academy"],
    ["  The  City   School #2 ", "the-city-school-2"],
    ["Écôle Privée", "ecole-privee"],
    ["---", ""],
  ])("suggests %j → %j", (name, expected) => {
    expect(suggestSlug(name)).toBe(expected);
  });

  it("always produces a valid slug for ordinary names", () => {
    const suggestion = suggestSlug("Beaconhouse (Main Campus), Lahore");
    expect(slugSchema.safeParse(suggestion).success).toBe(true);
  });
});
