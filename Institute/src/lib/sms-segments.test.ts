import { describe, expect, it } from "vitest";

import { countSmsSegments, isGsm7 } from "@/lib/sms-segments";

/**
 * 09 §4.3 segment math: GSM-7 160/153, extension chars cost 2 septets,
 * any non-GSM-7 char (all Urdu script) forces UCS-2 70/67.
 */

describe("isGsm7", () => {
  it("accepts the basic alphabet, digits and common punctuation", () => {
    expect(isGsm7("Fee reminder: Rs 1,200 due 2026-08-10. Ignore if paid!")).toBe(
      true,
    );
  });

  it("accepts extension-table characters", () => {
    expect(isGsm7("100% {ok} [really] ~5€ | ^ \\")).toBe(true);
  });

  it("rejects Urdu script and emoji", () => {
    expect(isGsm7("فیس یاد دہانی")).toBe(false);
    expect(isGsm7("ok 🎉")).toBe(false);
  });
});

describe("countSmsSegments — GSM-7", () => {
  it("empty body = 0 segments", () => {
    expect(countSmsSegments("")).toEqual({
      encoding: "gsm7",
      units: 0,
      segments: 0,
      perSegment: 160,
    });
  });

  it("160 septets fit one segment", () => {
    const body = "a".repeat(160);
    expect(countSmsSegments(body)).toEqual({
      encoding: "gsm7",
      units: 160,
      segments: 1,
      perSegment: 160,
    });
  });

  it("161 septets concatenate at 153/segment", () => {
    const info = countSmsSegments("a".repeat(161));
    expect(info).toMatchObject({ encoding: "gsm7", segments: 2, perSegment: 153 });
  });

  it("306 septets = 2 segments; 307 = 3", () => {
    expect(countSmsSegments("a".repeat(306)).segments).toBe(2);
    expect(countSmsSegments("a".repeat(307)).segments).toBe(3);
  });

  it("extension characters count two septets (ESC + char)", () => {
    // 79 'a' + '€' (2 septets) + 79 'a' = 160 septets → 1 segment...
    expect(countSmsSegments(`${"a".repeat(79)}€${"a".repeat(79)}`)).toMatchObject(
      { units: 160, segments: 1 },
    );
    // ...one more 'a' tips it to concatenated.
    expect(countSmsSegments(`${"a".repeat(80)}€${"a".repeat(79)}`)).toMatchObject(
      { units: 161, segments: 2, perSegment: 153 },
    );
    expect(countSmsSegments("€")).toMatchObject({ units: 2, segments: 1 });
  });
});

describe("countSmsSegments — UCS-2 (Urdu)", () => {
  it("a single Urdu character forces UCS-2", () => {
    expect(countSmsSegments("ف")).toEqual({
      encoding: "ucs2",
      units: 1,
      segments: 1,
      perSegment: 70,
    });
  });

  it("70 code units fit one segment; 71 concatenate at 67", () => {
    expect(countSmsSegments("ف".repeat(70))).toMatchObject({
      segments: 1,
      perSegment: 70,
    });
    expect(countSmsSegments("ف".repeat(71))).toMatchObject({
      segments: 2,
      perSegment: 67,
    });
  });

  it("134 code units = 2 segments; 135 = 3", () => {
    expect(countSmsSegments("ف".repeat(134)).segments).toBe(2);
    expect(countSmsSegments("ف".repeat(135)).segments).toBe(3);
  });

  it("one non-GSM char converts the WHOLE body (mixed en/ur)", () => {
    const info = countSmsSegments(`Fee reminder: ${"ف".repeat(3)}`);
    expect(info.encoding).toBe("ucs2");
    expect(info.units).toBe("Fee reminder: ".length + 3);
  });

  it("surrogate pairs (emoji) cost two code units", () => {
    const info = countSmsSegments("🎉");
    expect(info.encoding).toBe("ucs2");
    expect(info.units).toBe(2);
    expect(info.segments).toBe(1);
  });
});
