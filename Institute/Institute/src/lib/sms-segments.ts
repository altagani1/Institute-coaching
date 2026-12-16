/**
 * SMS segment/encoding math (09 §4.3) — isomorphic on purpose: the server
 * computes `sms_segments`/`cost_paisa` on every notification and delivery
 * row, and compose/template UIs show a live cost preview from the SAME
 * arithmetic.
 *
 * Rules (3GPP TS 23.038):
 * - Pure GSM-7 bodies pack 160 septets into one SMS; concatenated messages
 *   lose 7 septets to the UDH → 153 per segment. Extension-table characters
 *   (`^ { } \ [ ~ ] | €`) cost TWO septets (ESC + char).
 * - Any character outside the GSM-7 tables (all Urdu script) forces UCS-2:
 *   70 UTF-16 code units per single SMS, 67 when concatenated.
 */

export type SmsEncoding = "gsm7" | "ucs2";

export interface SmsSegmentInfo {
  encoding: SmsEncoding;
  /** Septets (gsm7) or UTF-16 code units (ucs2) the body occupies. */
  units: number;
  /** Physical SMS parts billed (0 for an empty body). */
  segments: number;
  /** Capacity of each part at this body's size (single vs concatenated). */
  perSegment: number;
}

/** GSM-7 basic character set (one septet each). */
const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";

/** GSM-7 extension table (ESC-prefixed — two septets each). */
const GSM7_EXTENDED = "^{}\\[~]|€";

const GSM7_BASIC_SET: ReadonlySet<string> = new Set(GSM7_BASIC);
const GSM7_EXTENDED_SET: ReadonlySet<string> = new Set(GSM7_EXTENDED);

const GSM7_SINGLE = 160;
const GSM7_CONCAT = 153;
const UCS2_SINGLE = 70;
const UCS2_CONCAT = 67;

/** True when every character of `body` fits the GSM-7 tables. */
export function isGsm7(body: string): boolean {
  for (const char of body) {
    if (!GSM7_BASIC_SET.has(char) && !GSM7_EXTENDED_SET.has(char)) {
      return false;
    }
  }
  return true;
}

/**
 * Encoding, unit count and billable segment count for an SMS body
 * (09 §4.3). Deterministic and side-effect free — safe for render-time
 * previews and delivery-time cost accounting alike.
 */
export function countSmsSegments(body: string): SmsSegmentInfo {
  if (isGsm7(body)) {
    let septets = 0;
    for (const char of body) {
      septets += GSM7_EXTENDED_SET.has(char) ? 2 : 1;
    }
    if (septets === 0) {
      return { encoding: "gsm7", units: 0, segments: 0, perSegment: GSM7_SINGLE };
    }
    if (septets <= GSM7_SINGLE) {
      return { encoding: "gsm7", units: septets, segments: 1, perSegment: GSM7_SINGLE };
    }
    return {
      encoding: "gsm7",
      units: septets,
      segments: Math.ceil(septets / GSM7_CONCAT),
      perSegment: GSM7_CONCAT,
    };
  }

  // UCS-2 counts UTF-16 code units — a surrogate pair (emoji) costs two.
  // (An empty body never reaches here: "" is vacuously GSM-7.)
  const units = body.length;
  if (units <= UCS2_SINGLE) {
    return { encoding: "ucs2", units, segments: 1, perSegment: UCS2_SINGLE };
  }
  return {
    encoding: "ucs2",
    units,
    segments: Math.ceil(units / UCS2_CONCAT),
    perSegment: UCS2_CONCAT,
  };
}
