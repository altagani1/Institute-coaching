import { describe, expect, it } from "vitest";

import {
  announcementFormSchema,
  CreateAnnouncementInputSchema,
  summarizeTargets,
  targetKey,
  targetLabel,
  TargetInputSchema,
  type AnnouncementFormValues,
  type TargetInput,
  type TargetLabelLookup,
} from "@/features/announcements/schemas";

const CLASS_ID = "01980000-0000-7000-8000-000000000001";
const SECTION_ID = "01980000-0000-7000-8000-000000000002";
const BATCH_ID = "01980000-0000-7000-8000-000000000003";

const lookup: TargetLabelLookup = {
  classNames: new Map([[CLASS_ID, "9th"]]),
  sectionNames: new Map([[SECTION_ID, "A"]]),
  batchNames: new Map([[BATCH_ID, "2026-27"]]),
};

describe("TargetInputSchema (chk_announcement_targets_scope mirror)", () => {
  it("accepts every legal shape", () => {
    const legal: TargetInput[] = [
      { targetType: "all_students" },
      { targetType: "teachers" },
      { targetType: "parents" },
      { targetType: "class", classId: CLASS_ID },
      { targetType: "section", classId: CLASS_ID, sectionId: SECTION_ID },
      { targetType: "batch", batchId: BATCH_ID },
    ];
    for (const target of legal) {
      expect(TargetInputSchema.parse(target)).toEqual(target);
    }
  });

  it("rejects scope ids that the type does not carry", () => {
    expect(
      TargetInputSchema.safeParse({ targetType: "class" }).success,
    ).toBe(false);
    expect(
      TargetInputSchema.safeParse({
        targetType: "section",
        classId: CLASS_ID,
      }).success,
    ).toBe(false);
    expect(TargetInputSchema.safeParse({ targetType: "batch" }).success).toBe(
      false,
    );
  });
});

describe("targetKey / targetLabel / summarizeTargets", () => {
  it("keys are stable identities per symbolic target", () => {
    expect(targetKey({ targetType: "all_students" })).toBe("all_students");
    expect(targetKey({ targetType: "class", classId: CLASS_ID })).toBe(
      `class:${CLASS_ID}`,
    );
    expect(
      targetKey({
        targetType: "section",
        classId: CLASS_ID,
        sectionId: SECTION_ID,
      }),
    ).toBe(`section:${CLASS_ID}:${SECTION_ID}`);
  });

  it("labels resolve names through the lookup (mirror or server join)", () => {
    expect(targetLabel({ targetType: "class", classId: CLASS_ID }, lookup)).toBe(
      "Class 9th",
    );
    expect(
      targetLabel(
        { targetType: "section", classId: CLASS_ID, sectionId: SECTION_ID },
        lookup,
      ),
    ).toBe("Class 9th — Sec A");
    expect(targetLabel({ targetType: "batch", batchId: BATCH_ID }, lookup)).toBe(
      "Batch 2026-27",
    );
    expect(targetLabel({ targetType: "parents" }, lookup)).toBe("Parents");
  });

  it("summary joins with a middot and dashes when empty", () => {
    expect(
      summarizeTargets(
        [{ targetType: "teachers" }, { targetType: "class", classId: CLASS_ID }],
        lookup,
      ),
    ).toBe("Teachers · Class 9th");
    expect(summarizeTargets([], lookup)).toBe("—");
  });
});

describe("announcementFormSchema (composer cross-field rules)", () => {
  const base: AnnouncementFormValues = {
    title: "PTM Friday",
    body: "Parent–teacher meeting at 10am.",
    sendSms: true,
    targets: [{ targetType: "parents" }],
    publishMode: "draft",
    publishAtLocal: "",
    expiresAtLocal: "",
  };

  it("accepts a draft without any datetimes", () => {
    expect(announcementFormSchema.safeParse(base).success).toBe(true);
  });

  it("schedule mode requires a future publish time", () => {
    const missing = announcementFormSchema.safeParse({
      ...base,
      publishMode: "schedule",
    });
    expect(missing.success).toBe(false);

    const past = announcementFormSchema.safeParse({
      ...base,
      publishMode: "schedule",
      publishAtLocal: "2020-01-01T09:00",
    });
    expect(past.success).toBe(false);

    const future = announcementFormSchema.safeParse({
      ...base,
      publishMode: "schedule",
      publishAtLocal: "2999-01-01T09:00",
    });
    expect(future.success).toBe(true);
  });

  it("expiry must land after the scheduled publish time", () => {
    const result = announcementFormSchema.safeParse({
      ...base,
      publishMode: "schedule",
      publishAtLocal: "2999-01-02T09:00",
      expiresAtLocal: "2999-01-01T09:00",
    });
    expect(result.success).toBe(false);
  });

  it("rejects duplicate audience targets", () => {
    const result = announcementFormSchema.safeParse({
      ...base,
      targets: [{ targetType: "parents" }, { targetType: "parents" }],
    });
    expect(result.success).toBe(false);
  });
});

describe("CreateAnnouncementInputSchema", () => {
  it("parses ISO instants into Dates (wire → service boundary)", () => {
    const parsed = CreateAnnouncementInputSchema.parse({
      title: "T",
      body: "B",
      sendSms: false,
      targets: [{ targetType: "teachers" }],
      mode: "schedule",
      publishAt: "2999-01-01T04:00:00.000Z",
      expiresAt: "2999-02-01T04:00:00.000Z",
    });
    expect(parsed.publishAt).toBeInstanceOf(Date);
    expect(parsed.expiresAt).toBeInstanceOf(Date);
    expect(parsed.publishAt?.toISOString()).toBe("2999-01-01T04:00:00.000Z");
  });

  it("rejects non-ISO publish values", () => {
    expect(
      CreateAnnouncementInputSchema.safeParse({
        title: "T",
        body: "B",
        sendSms: false,
        targets: [{ targetType: "teachers" }],
        mode: "schedule",
        publishAt: "tomorrow",
      }).success,
    ).toBe(false);
  });
});
